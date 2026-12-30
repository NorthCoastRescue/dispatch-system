(() => {
    const trigger = document.getElementById('userMenuBtn');
    const menu = document.getElementById('dropdownMenu');
    if (!trigger || !menu) return;

    function setOpen(open) {
        menu.hidden = !open;
        trigger.setAttribute('aria-expanded', String(open));
    }

    trigger.addEventListener('click', () => setOpen(menu.hidden));
    document.addEventListener('click', (event) => {
        if (!trigger.contains(event.target) && !menu.contains(event.target)) setOpen(false);
    });
    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape' || menu.hidden) return;
        setOpen(false);
        trigger.focus();
    });
})();
