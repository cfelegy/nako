#import <AppKit/AppKit.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <unistd.h>

bool nako_unlocked(void) {
    @autoreleasepool {
        NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
        return geteuid() != 0 && [session[(__bridge NSString *)kCGSessionOnConsoleKey] boolValue]
            && [session[(__bridge NSString *)kCGSessionLoginDoneKey] boolValue]
            && ![session[@"CGSSessionScreenIsLocked"] boolValue]
            && !CGDisplayIsAsleep(CGMainDisplayID());
    }
}

// Rune also runs on macOS versions that predate ScreenCaptureKit. Don't link
// the framework at launch or require updates for users who don't share.
bool nako_supported(void) {
    if (@available(macOS 14, *)) {
        static bool supported;
        static dispatch_once_t once;
        dispatch_once(&once, ^{
            @autoreleasepool {
                NSBundle *kit = [NSBundle bundleWithPath:@"/System/Library/Frameworks/ScreenCaptureKit.framework"];
                supported = [kit load] && NSClassFromString(@"SCScreenshotManager") != Nil;
            }
        });
        return supported;
    }
    return false;
}

uint32_t nako_primary(int32_t *width, int32_t *height) {
    CGDirectDisplayID display = CGMainDisplayID();
    CGSize size = CGDisplayBounds(display).size;
    *width = size.width;
    *height = size.height;
    return display;
}

// Reuse only the display filter, never a running stream or an image. Capture
// and single-frame jobs on different blocking workers can share the filter.
static id cachedFilter;
static uint32_t cachedDisplay;
static CGSize cachedSize;

bool nako_prepare(uint32_t displayID, int32_t width, int32_t height) {
    if (@available(macOS 14, *)) {
        @autoreleasepool {
            CGSize size = CGSizeMake(width, height);
            @synchronized (NSClassFromString(@"SCScreenshotManager")) {
                if (cachedFilter && cachedDisplay == displayID && CGSizeEqualToSize(size, cachedSize)) return true;
            }
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            __block SCContentFilter *filter;
            [NSClassFromString(@"SCShareableContent") getShareableContentWithCompletionHandler:
                ^(SCShareableContent *content, NSError *error) {
                for (SCDisplay *display in content.displays) {
                    if (display.displayID != displayID || error) continue;
                    filter = [[NSClassFromString(@"SCContentFilter") alloc]
                        initWithDisplay:display excludingWindows:@[]];
                    break;
                }
                dispatch_semaphore_signal(done);
            }];
            if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) || !filter) return false;
            @synchronized (NSClassFromString(@"SCScreenshotManager")) {
                cachedFilter = filter;
                cachedDisplay = displayID;
                cachedSize = size;
            }
            return true;
        }
    }
    return false;
}

bool nako_capture(uint32_t displayID, uint32_t w, uint32_t h, uint8_t *pixels) {
    if (@available(macOS 14, *)) {
        @autoreleasepool {
            SCContentFilter *filter;
            Class manager = NSClassFromString(@"SCScreenshotManager");
            @synchronized (manager) {
                if (!cachedFilter || cachedDisplay != displayID || displayID != CGMainDisplayID()) return false;
                filter = cachedFilter;
            }
            SCStreamConfiguration *config = [NSClassFromString(@"SCStreamConfiguration") new];
            config.width = w;
            config.height = h;
            config.showsCursor = YES;
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            __block id result;
            [manager captureImageWithFilter:filter configuration:config completionHandler:^(CGImageRef image, NSError *error) {
                if (!error) result = (__bridge id)image;
                dispatch_semaphore_signal(done);
            }];
            if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC))
                || !result || !nako_unlocked()) {
                @synchronized (manager) {
                    if (cachedFilter == filter) cachedFilter = nil;
                }
                return false;
            }
            CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
            CGContextRef ctx = CGBitmapContextCreate(pixels, w, h, 8, w * 4, color,
                kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little);
            CGColorSpaceRelease(color);
            if (!ctx) return false;
            CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), (__bridge CGImageRef)result);
            CGContextRelease(ctx);
            return true;
        }
    }
    return false;
}

// Window Server lists windows that ignore the mouse too.
static _Atomic uint32_t passing[3];

void nako_see_through(const uint32_t *windows, size_t len) {
    for (size_t i = 0; i < 3; i++) passing[i] = i < len ? windows[i] : 0;
}

static bool externalPoint(CGPoint point) {
    @autoreleasepool {
        if (!nako_unlocked() || !CGRectContainsPoint(CGDisplayBounds(CGMainDisplayID()), point)) return false;
        NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID));
        for (NSDictionary *window in windows) {
            CGRect bounds;
            if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)window[(id)kCGWindowBounds], &bounds)) return false;
            if (CGRectContainsPoint(bounds, point)) {
                int pid = [window[(id)kCGWindowOwnerPID] intValue];
                uint32_t number = [window[(id)kCGWindowNumber] unsignedIntValue];
                if (pid == getpid() && (number == passing[0] || number == passing[1] || number == passing[2])) continue;
                return pid > 0 && pid != getpid();
            }
        }
        return false;
    }
}

// Minimizing leaves this app frontmost, where keys are refused.
void nako_step_aside(void) {
    @autoreleasepool {
        if (!NSThread.isMainThread || !NSApp.isActive) return;
        NSRunningApplication *next;
        NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
        for (NSDictionary *window in windows) {
            int pid = [window[(id)kCGWindowOwnerPID] intValue];
            if (pid == getpid() || [window[(id)kCGWindowLayer] intValue] != 0) continue;
            NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
            if (app.activationPolicy != NSApplicationActivationPolicyRegular) continue;
            next = app;
            break;
        }
        if (!next) next = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.finder"].firstObject;
        if (!next) return;
        if (@available(macOS 14, *)) [NSApp yieldActivationToApplication:next];
        [next activateWithOptions:0];
    }
}

static void post(CGEventRef event, uint8_t modifiers) {
    CGEventFlags flags = 0;
    if (modifiers & 1) flags |= kCGEventFlagMaskControl;
    if (modifiers & 2) flags |= kCGEventFlagMaskShift;
    if (modifiers & 4) flags |= kCGEventFlagMaskAlternate;
    if (modifiers & 8) flags |= kCGEventFlagMaskCommand;
    CGEventSetFlags(event, flags);
    CGEventPost(kCGHIDEventTap, event);
    CFRelease(event);
}

bool nako_cursor(int32_t *x, int32_t *y) {
    CGEventRef event = CGEventCreate(NULL);
    if (!event) return false;
    CGPoint point = CGEventGetLocation(event);
    CFRelease(event);
    *x = point.x;
    *y = point.y;
    return true;
}

static bool mouse(CGPoint point, bool right, CGEventType type, int count, uint8_t modifiers) {
    CGEventRef event = CGEventCreateMouseEvent(NULL, type, point, right ? kCGMouseButtonRight : kCGMouseButtonLeft);
    if (!event) return false;
    CGEventSetIntegerValueField(event, kCGMouseEventClickState, count);
    post(event, modifiers);
    return true;
}

bool nako_motion(int32_t x, int32_t y, bool drag, bool right, uint8_t modifiers) {
    CGPoint point = CGPointMake(x, y);
    CGEventType type = !drag ? kCGEventMouseMoved : right ? kCGEventRightMouseDragged : kCGEventLeftMouseDragged;
    return externalPoint(point) && mouse(point, right, type, 0, modifiers);
}

bool nako_button(int32_t x, int32_t y, bool right, bool down, uint8_t count, uint8_t modifiers) {
    CGPoint point = CGPointMake(x, y);
    if (down ? !externalPoint(point) : !nako_unlocked()) return false;
    CGEventType type = right ? (down ? kCGEventRightMouseDown : kCGEventRightMouseUp)
                             : (down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp);
    return mouse(point, right, type, count, modifiers);
}

bool nako_pointer(uint8_t action, int32_t x, int32_t y) {
    if (!nako_motion(x, y, false, false, 0)) return false;
    if (action == 0) return true;
    for (int i = 1; i <= (action == 3 ? 2 : 1); i++) {
        if (!nako_button(x, y, action == 2, true, i, 0) || !nako_button(x, y, action == 2, false, i, 0)) return false;
    }
    return true;
}

bool nako_scroll(int32_t x, int32_t y, int32_t dx, int32_t dy, uint8_t modifiers) {
    CGPoint point = CGPointMake(x, y);
    if (!externalPoint(point)) return false;
    CGEventRef event = CGEventCreateScrollWheelEvent2(NULL, kCGScrollEventUnitPixel, 2, -dy, -dx, 0);
    if (!event) return false;
    CGEventSetLocation(event, point);
    post(event, modifiers);
    return true;
}

bool nako_key(uint8_t modifiers, uint16_t code, const uint16_t *text, size_t len, bool down) {
    @autoreleasepool {
        if (!nako_unlocked()) return false;
        if (down) {
            pid_t pid = NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
            if (pid <= 0 || pid == getpid()) return false;
        }
        CGEventRef event = CGEventCreateKeyboardEvent(NULL, code, down);
        if (!event) return false;
        if (text) CGEventKeyboardSetUnicodeString(event, len, text);
        post(event, modifiers);
        return true;
    }
}
