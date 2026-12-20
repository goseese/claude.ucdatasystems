// Shell behaviour for every signed in page: the sidebar, light or dark, dialogs, copy buttons
// and "are you sure" forms.
(function ()
{
    var root = document.documentElement;
    var overlay = document.getElementById("nav-overlay");

    function store(key, value)
    {
        try { localStorage.setItem(key, value); } catch (e) { /* private mode: not remembered */ }
    }

    function closeDrawer()
    {
        root.removeAttribute("data-nav");
        if (overlay) { overlay.classList.add("hidden"); }
    }

    var navToggle = document.getElementById("nav-toggle");
    if (navToggle)
    {
        navToggle.addEventListener("click", function ()
        {
            if (window.matchMedia("(min-width: 64rem)").matches)
            {
                var icon = root.getAttribute("data-sidebar") === "icon";
                if (icon) { root.removeAttribute("data-sidebar"); } else { root.setAttribute("data-sidebar", "icon"); }
                store("sidebar", icon ? "full" : "icon");
                return;
            }
            if (root.getAttribute("data-nav") === "open") { closeDrawer(); return; }
            root.setAttribute("data-nav", "open");
            if (overlay) { overlay.classList.remove("hidden"); }
        });
    }
    if (overlay) { overlay.addEventListener("click", closeDrawer); }

    var themeToggle = document.getElementById("theme-toggle");
    if (themeToggle)
    {
        themeToggle.addEventListener("click", function ()
        {
            var dark = root.classList.toggle("dark");
            store("theme", dark ? "dark" : "light");
            document.dispatchEvent(new CustomEvent("themechange"));
        });
    }

    document.addEventListener("click", function (e)
    {
        var opener = e.target.closest("[data-dialog]");
        if (opener)
        {
            var dlg = document.getElementById(opener.getAttribute("data-dialog"));
            if (dlg && dlg.showModal) { dlg.showModal(); }
            return;
        }
        var closer = e.target.closest("[data-close]");
        if (closer)
        {
            var open = closer.closest("dialog");
            if (open) { open.close(); }
            return;
        }
        var copy = e.target.closest("[data-copy]");
        if (copy)
        {
            var source = document.querySelector(copy.getAttribute("data-copy"));
            var text = source ? (source.value !== undefined ? source.value : source.textContent) : "";
            navigator.clipboard.writeText(text).then(function ()
            {
                var old = copy.textContent;
                copy.textContent = "Copied";
                setTimeout(function () { copy.textContent = old; }, 1500);
            });
        }
    });

    document.addEventListener("submit", function (e)
    {
        var msg = e.target.getAttribute("data-confirm");
        if (msg && !window.confirm(msg)) { e.preventDefault(); }
    });

    // A dialog asked for by the page (for example after a refused share): data-open-dialog on <body> or any element.
    var auto = document.querySelector("[data-open-dialog]");
    if (auto)
    {
        var d = document.getElementById(auto.getAttribute("data-open-dialog"));
        if (d && d.showModal) { d.showModal(); }
    }
})();
