#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>

extern bool nako_unlocked(void);
typedef void (*Completion)(bool restart);

typedef struct {
    bool accessibility;
    bool recording;
    bool ready;
} Permissions;

static Permissions permissions(void) {
    // macOS can report Accessibility trust before this process can post events.
    // Use trust to advance the guide, but require both driver checks to finish.
    bool input = CGPreflightPostEventAccess();
    bool recording = CGPreflightScreenCaptureAccess();
    return (Permissions){input || AXIsProcessTrusted(), recording, input && recording};
}

// A separate nonactivating panel keeps the instructions visible while the user
// works in System Settings. Never read or manipulate the controls in Settings.
@interface NakoPermissionGuide : NSPanel
@property Completion complete;
@property (strong) NSTimer *timer;
@property NSTextField *heading;
@property NSButton *accessibilityButton;
@property NSButton *recordingButton;
@property NSButton *currentPane;
@end

static NakoPermissionGuide *guide;

@implementation NakoPermissionGuide
- (instancetype)init {
    self = [super initWithContentRect:NSMakeRect(0, 0, 370, 212)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskNonactivatingPanel
        backing:NSBackingStoreBuffered defer:NO];
    if (!self) return nil;
    self.title = @"Set up sharing";
    self.releasedWhenClosed = NO;
    self.floatingPanel = YES;
    self.level = NSFloatingWindowLevel;
    self.hidesOnDeactivate = NO;
    self.movableByWindowBackground = YES;
    self.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace | NSWindowCollectionBehaviorFullScreenAuxiliary;

    _heading = [NSTextField labelWithString:@"Turn on Nako in System Settings"];
    _heading.font = [NSFont boldSystemFontOfSize:16];
    _accessibilityButton = [NSButton buttonWithTitle:@"Open Settings" target:self action:@selector(openSettings:)];
    _recordingButton = [NSButton buttonWithTitle:@"Open Settings" target:self action:@selector(openSettings:)];
    NSStackView *input = [self row:@"Accessibility" detail:@"Allow clicks and typing" button:_accessibilityButton];
    NSStackView *screen = [self row:@"Screen Recording" detail:@"Allow screen sharing" button:_recordingButton];

    NSTextField *hint = [NSTextField labelWithString:@"Already turned both on?"];
    hint.textColor = NSColor.secondaryLabelColor;
    hint.font = [NSFont systemFontOfSize:12];
    NSButton *restart = [NSButton buttonWithTitle:@"Restart Nako" target:self action:@selector(relaunch:)];
    NSStackView *footer = [NSStackView stackViewWithViews:@[hint, [NSView new], restart]];
    footer.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    footer.alignment = NSLayoutAttributeCenterY;
    NSBox *divider = [NSBox new];
    divider.boxType = NSBoxSeparator;
    NSStackView *stack = [NSStackView stackViewWithViews:@[_heading, input, screen, divider, footer]];
    stack.orientation = NSUserInterfaceLayoutOrientationVertical;
    stack.alignment = NSLayoutAttributeLeading;
    stack.spacing = 16;
    stack.translatesAutoresizingMaskIntoConstraints = NO;
    [self.contentView addSubview:stack];
    [NSLayoutConstraint activateConstraints:@[
        [stack.leadingAnchor constraintEqualToAnchor:self.contentView.leadingAnchor constant:18],
        [stack.topAnchor constraintEqualToAnchor:self.contentView.topAnchor constant:16],
        [stack.trailingAnchor constraintEqualToAnchor:self.contentView.trailingAnchor constant:-18],
        [input.widthAnchor constraintEqualToAnchor:stack.widthAnchor],
        [screen.widthAnchor constraintEqualToAnchor:stack.widthAnchor],
        [divider.widthAnchor constraintEqualToAnchor:stack.widthAnchor],
        [footer.widthAnchor constraintEqualToAnchor:stack.widthAnchor],
    ]];
    return self;
}

- (NSStackView *)row:(NSString *)name detail:(NSString *)detail button:(NSButton *)button {
    NSTextField *title = [NSTextField labelWithString:name];
    title.font = [NSFont boldSystemFontOfSize:13];
    NSTextField *subtitle = [NSTextField labelWithString:detail];
    subtitle.font = [NSFont systemFontOfSize:12];
    subtitle.textColor = NSColor.secondaryLabelColor;
    NSStackView *labels = [NSStackView stackViewWithViews:@[title, subtitle]];
    labels.orientation = NSUserInterfaceLayoutOrientationVertical;
    labels.alignment = NSLayoutAttributeLeading;
    labels.spacing = 2;
    button.accessibilityLabel = [@"Open Settings for " stringByAppendingString:name];
    NSStackView *row = [NSStackView stackViewWithViews:@[labels, [NSView new], button]];
    row.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    row.alignment = NSLayoutAttributeCenterY;
    return row;
}

- (void)close {
    [self.timer invalidate];
    self.timer = nil;
    [super close];
    if (guide == self) guide = nil;
}

- (void)finish:(bool)restart {
    Completion done = self.complete;
    [self close];
    done(restart);
}

- (void)relaunch:(id)sender {
    [self finish:true];
}

- (void)openSettings:(NSButton *)button {
    if (guide != self || !button.enabled) return;
    self.currentPane = button;
    BOOL recording = button == self.recordingButton;
    if (recording) {
        if (CGRequestScreenCaptureAccess()) return;
    } else {
        NSDictionary *options = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES};
        if (AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options)) return;
    }
    if (guide != self) return;
    NSString *pane = recording ? @"Privacy_ScreenCapture" : @"Privacy_Accessibility";
    NSString *url = [@"x-apple.systempreferences:com.apple.preference.security?" stringByAppendingString:pane];
    if (![NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:url]]) {
        self.heading.stringValue = @"System Settings → Privacy & Security";
    }
}

- (void)updateButton:(NSButton *)button allowed:(BOOL)allowed {
    if (button.enabled == !allowed) return;
    button.enabled = !allowed;
    button.title = allowed ? @"✓ Allowed" : @"Open Settings";
    NSString *name = button == self.recordingButton ? @"Screen Recording" : @"Accessibility";
    button.accessibilityLabel = allowed ? [name stringByAppendingString:@" allowed"]
                                        : [@"Open Settings for " stringByAppendingString:name];
}

- (void)check:(NSTimer *)timer {
    if (guide != self) return;
    if (!nako_unlocked()) { [self close]; return; }
    Permissions p = permissions();
    if (p.ready) { [self finish:false]; return; }
    [self updateButton:self.accessibilityButton allowed:p.accessibility];
    [self updateButton:self.recordingButton allowed:p.recording];
    // Advance once when the open pane is granted. Never pull the user back
    // from a pane they opened manually while the other check was delayed.
    if (!timer || !self.currentPane.enabled) {
        if (!p.accessibility) [self openSettings:self.accessibilityButton];
        else if (!p.recording) [self openSettings:self.recordingButton];
    }
}

- (void)start {
    NSScreen *screen = NSApp.mainWindow.screen ?: NSScreen.mainScreen;
    NSRect area = screen.visibleFrame;
    [self setFrameTopLeftPoint:NSMakePoint(NSMinX(area) + 16, NSMaxY(area) - 20)];
    [self orderFrontRegardless];
    [self check:nil];
    if (guide == self) {
        self.timer = [NSTimer timerWithTimeInterval:0.6 target:self selector:@selector(check:) userInfo:nil repeats:YES];
        [NSRunLoop.mainRunLoop addTimer:self.timer forMode:NSRunLoopCommonModes];
    }
}
@end

void nako_guide_permissions(Completion done) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (guide) { [guide orderFrontRegardless]; [guide check:nil]; return; }
        guide = [NakoPermissionGuide new];
        guide.complete = done;
        [guide start];
    });
}
