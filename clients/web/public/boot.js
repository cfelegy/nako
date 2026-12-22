import init, { setVisibleBottom } from './app.js';

function watchKeyboard(viewport) {
    // Safari can shrink innerHeight without resizing the fixed chat canvas.
    let frame, timer;
    function measure() {
        frame = 0;
        const { height, offsetTop, scale } = viewport;
        setVisibleBottom(height > 0 && scale === 1 ? height + Math.max(0, offsetTop) : undefined);
    }
    function refresh() {
        if (!frame) frame = requestAnimationFrame(measure);
        // WebKit can settle the final size or pan after its last event.
        clearTimeout(timer);
        timer = setTimeout(measure, 400);
    }
    viewport.addEventListener('resize', refresh);
    viewport.addEventListener('scroll', refresh);
    document.addEventListener('focusin', refresh);
    document.addEventListener('focusout', refresh);
    refresh();
}

// Tabs share the login cookie, but not the chats already in memory.
window.addEventListener('storage', event => {
    if (event.key === 'nako-login') location.reload();
});
try {
    await init();
    // iOS exposes standalone in both Safari tabs (false) and Home Screen apps (true).
    if ('standalone' in navigator && window.visualViewport) watchKeyboard(window.visualViewport);
    document.querySelector('#status').remove();
} catch (error) {
    document.querySelector('#status').textContent = String(error);
    console.error(error);
}
