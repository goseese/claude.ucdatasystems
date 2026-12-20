// The chat page: shows replies as Markdown, sends a message and reads the reply as it streams
// (server sent events over fetch), attaches files, and changes the model.
(function ()
{
    var page = document.getElementById("chat");
    if (!page) { return; }
    var uid = page.getAttribute("data-uid");
    var isSuper = page.getAttribute("data-super") === "1";
    var csrf = document.querySelector("meta[name=csrf-token]").getAttribute("content");
    var scroller = document.getElementById("scroller");
    var list = document.getElementById("messages");
    var form = document.getElementById("composer");
    var text = document.getElementById("text");
    var sendBtn = document.getElementById("send");
    var fileInput = document.getElementById("file-input");
    var chips = document.getElementById("chips");
    var errorBox = document.getElementById("send-error");
    var picked = [];
    var busy = false;

    marked.setOptions({ gfm: true, breaks: true });

    function setHljsTheme()
    {
        var dark = document.documentElement.classList.contains("dark");
        document.getElementById("hljs-dark").disabled = !dark;
        document.getElementById("hljs-light").disabled = dark;
    }
    setHljsTheme();
    document.addEventListener("themechange", setHljsTheme);

    // Markdown to safe HTML. Links open in a new tab; code blocks get a bar with a Copy button.
    function render(el, raw, final)
    {
        el.innerHTML = DOMPurify.sanitize(marked.parse(raw || ""));
        var links = el.querySelectorAll("a[href]");
        for (var i = 0; i < links.length; i++) { links[i].target = "_blank"; links[i].rel = "noopener noreferrer"; }
        if (!final) { return; }
        var blocks = el.querySelectorAll("pre > code");
        for (var j = 0; j < blocks.length; j++)
        {
            var code = blocks[j];
            try { hljs.highlightElement(code); } catch (e) { /* plain text is fine */ }
            var lang = (code.className.match(/language-([\w+-]+)/) || [])[1] || "text";
            var bar = document.createElement("div");
            bar.className = "code-bar";
            var name = document.createElement("span");
            name.textContent = lang;
            var copy = document.createElement("button");
            copy.type = "button";
            copy.className = "hover:text-foreground cursor-pointer";
            copy.textContent = "Copy";
            copy.addEventListener("click", copier(code, copy));
            bar.appendChild(name);
            bar.appendChild(copy);
            code.parentNode.insertBefore(bar, code);
        }
    }

    function copier(code, button)
    {
        return function ()
        {
            navigator.clipboard.writeText(code.textContent).then(function ()
            {
                button.textContent = "Copied";
                setTimeout(function () { button.textContent = "Copy"; }, 1500);
            });
        };
    }

    var existing = list.querySelectorAll("[data-md]");
    for (var i = 0; i < existing.length; i++) { render(existing[i], existing[i].textContent, true); }

    function nearBottom()
    {
        return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
    }
    function toBottom()
    {
        scroller.scrollTop = scroller.scrollHeight;
    }
    toBottom();

    function showError(message)
    {
        errorBox.querySelector("span").textContent = message;
        errorBox.hidden = false;
    }

    function grow()
    {
        text.style.height = "auto";
        text.style.height = Math.min(text.scrollHeight, 192) + "px";
    }
    text.addEventListener("input", grow);
    text.addEventListener("keydown", function (e)
    {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing)
        {
            e.preventDefault();
            form.requestSubmit();
        }
    });

    // Attachments
    function drawChips()
    {
        chips.innerHTML = "";
        picked.forEach(function (f, index)
        {
            var chip = document.createElement("span");
            chip.className = "badge badge-muted";
            var label = document.createElement("span");
            label.textContent = f.name;
            var remove = document.createElement("button");
            remove.type = "button";
            remove.className = "cursor-pointer hover:text-destructive";
            remove.setAttribute("aria-label", "Remove " + f.name);
            remove.textContent = "\u00d7";
            remove.addEventListener("click", function () { picked.splice(index, 1); drawChips(); });
            chip.appendChild(label);
            chip.appendChild(remove);
            chips.appendChild(chip);
        });
    }
    function addFiles(files)
    {
        for (var k = 0; k < files.length && picked.length < 10; k++) { picked.push(files[k]); }
        drawChips();
    }
    document.getElementById("attach").addEventListener("click", function () { fileInput.click(); });
    fileInput.addEventListener("change", function () { addFiles(fileInput.files); fileInput.value = ""; });
    text.addEventListener("paste", function (e)
    {
        var files = e.clipboardData && e.clipboardData.files;
        if (files && files.length) { e.preventDefault(); addFiles(files); }
    });
    page.addEventListener("dragover", function (e) { e.preventDefault(); });
    page.addEventListener("drop", function (e)
    {
        e.preventDefault();
        if (e.dataTransfer && e.dataTransfer.files.length) { addFiles(e.dataTransfer.files); }
    });

    // Model menu
    var model = document.getElementById("model");
    model.addEventListener("change", function ()
    {
        fetch("/chats/" + uid + "/model", { method: "POST", headers: { "Content-Type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ model: model.value }) })
            .then(function (res) { if (!res.ok) { showError("The model could not be changed. Reload the page and try again."); } })
            .catch(function () { showError("The model could not be changed. Check your connection."); });
    });

    function addUserBubble(message, names)
    {
        var wrap = document.createElement("div");
        wrap.className = "flex flex-col items-end gap-1";
        names.forEach(function (n)
        {
            var chip = document.createElement("span");
            chip.className = "badge badge-muted";
            chip.textContent = n;
            wrap.appendChild(chip);
        });
        var bubble = document.createElement("div");
        bubble.className = "bubble-user";
        bubble.textContent = message;
        wrap.appendChild(bubble);
        list.appendChild(wrap);
        return wrap;
    }

    function setBusy(on)
    {
        busy = on;
        sendBtn.disabled = on;
    }

    form.addEventListener("submit", function (e)
    {
        e.preventDefault();
        if (busy) { return; }
        var message = text.value.trim();
        if (!message) { return; }
        errorBox.hidden = true;
        var empty = document.getElementById("empty");
        if (empty) { empty.remove(); }

        var data = new FormData();
        data.append("text", message);
        picked.forEach(function (f) { data.append("files", f, f.name); });
        addUserBubble(message, picked.map(function (f) { return f.name; }));
        picked = [];
        drawChips();
        text.value = "";
        grow();

        var holder = document.createElement("div");
        var out = document.createElement("div");
        out.className = "md typing";
        holder.appendChild(out);
        list.appendChild(holder);
        toBottom();
        setBusy(true);

        var raw = "";
        var pending = false;
        function paint()
        {
            pending = false;
            var stick = nearBottom();
            render(out, raw, false);
            if (stick) { toBottom(); }
        }

        function handle(event)
        {
            if (event.type === "text")
            {
                raw += event.text;
                if (!pending) { pending = true; setTimeout(paint, 80); }
            }
            else if (event.type === "user" && event.problems && event.problems.length)
            {
                showError("Not attached: " + event.problems.join(" "));
            }
            else if (event.type === "done")
            {
                raw = event.full || raw;
                out.classList.remove("typing");
                render(out, raw, true);
                if (event.title) { document.getElementById("chat-title").textContent = event.title; document.title = event.title; }
                if (isSuper && typeof event.cost === "number")
                {
                    var meta = document.createElement("div");
                    meta.className = "mt-1.5 text-xs text-muted-foreground tabular-nums";
                    meta.title = "Only you see this.";
                    meta.textContent = "$" + event.cost.toFixed(4) + " \u00b7 " + model.value + " \u00b7 " + (event.tokens.input + event.tokens.cacheRead + event.tokens.cacheWrite).toLocaleString() + " in (" + event.tokens.cacheRead.toLocaleString() + " cached), " + event.tokens.output.toLocaleString() + " out";
                    holder.appendChild(meta);
                    var total = document.getElementById("cost-total");
                    if (total) { total.textContent = event.total.toFixed(2); }
                }
                finished = true;
            }
            else if (event.type === "error")
            {
                finished = true;
                out.classList.remove("typing");
                if (raw) { render(out, raw, true); } else { holder.remove(); }
                showError(event.message + (event.detail ? " (" + event.detail + ")" : ""));
            }
        }

        var finished = false;
        fetch("/chats/" + uid + "/messages", { method: "POST", headers: { "x-csrf-token": csrf }, body: data })
            .then(function (res)
            {
                if (!res.ok || !res.body) { throw new Error("status " + res.status); }
                var reader = res.body.getReader();
                var decoder = new TextDecoder();
                var buffer = "";
                function pump()
                {
                    return reader.read().then(function (step)
                    {
                        if (step.done) { return; }
                        buffer += decoder.decode(step.value, { stream: true });
                        var parts = buffer.split("\n\n");
                        buffer = parts.pop();
                        parts.forEach(function (part)
                        {
                            part.split("\n").forEach(function (line)
                            {
                                if (line.indexOf("data: ") !== 0) { return; }
                                try { handle(JSON.parse(line.slice(6))); } catch (err) { /* a broken line is skipped */ }
                            });
                        });
                        return pump();
                    });
                }
                return pump();
            })
            .then(function ()
            {
                if (!finished)
                {
                    out.classList.remove("typing");
                    if (raw) { render(out, raw, true); } else { holder.remove(); }
                    showError("The connection was lost before the reply finished. Reload the page to see what was saved.");
                }
            })
            .catch(function ()
            {
                out.classList.remove("typing");
                if (!raw) { holder.remove(); }
                showError("The message could not be sent. Check your connection and try again.");
            })
            .then(function ()
            {
                setBusy(false);
                text.focus();
            });
    });
})();
