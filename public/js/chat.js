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
            if (isPage(lang, code.textContent))
            {
                var show = document.createElement("button");
                show.type = "button";
                show.className = "ml-auto mr-3 font-medium text-foreground hover:underline cursor-pointer";
                show.textContent = "Preview";
                show.setAttribute("data-preview", "");
                show.addEventListener("click", previewer(code));
                bar.appendChild(show);
            }
            bar.appendChild(copy);
            code.parentNode.insertBefore(bar, code);
        }
    }

    // A code block that is a web page (or a drawing) the side panel can show.
    function isPage(lang, source)
    {
        if (lang === "html" || lang === "svg" || lang === "xhtml") { return true; }
        return /^\s*(<!doctype html|<html[\s>]|<svg[\s>])/i.test(source);
    }

    // The side panel. The page runs in a sandboxed frame: scripts work, but with no
    // allow-same-origin it has an origin of its own, so it cannot read this site, its cookies or
    // the person's sign in. No "open in a new tab": a page opened that way would run as this site.
    var panel = document.getElementById("preview");
    var panelBody = document.getElementById("preview-body");
    var shown = "";

    function openPreview(source)
    {
        shown = source;
        panelBody.textContent = "";
        var frame = document.createElement("iframe");
        frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox");
        frame.setAttribute("referrerpolicy", "no-referrer");
        frame.title = "Page preview";
        frame.srcdoc = source;
        panelBody.appendChild(frame);
        panel.hidden = false;
    }

    function previewer(code)
    {
        return function () { openPreview(code.textContent); };
    }

    document.getElementById("preview-close").addEventListener("click", function ()
    {
        panel.hidden = true;
        panelBody.textContent = "";
    });
    document.getElementById("preview-reload").addEventListener("click", function () { if (shown) { openPreview(shown); } });
    document.getElementById("preview-download").addEventListener("click", function ()
    {
        if (!shown) { return; }
        var svg = /^\s*<svg[\s>]/i.test(shown);
        var link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([shown], { type: svg ? "image/svg+xml" : "text/html" }));
        link.download = svg ? "drawing.svg" : "page.html";
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(link.href); }, 1000);
    });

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

    // A memory entry Claude drafted, shown under its reply. Nothing is stored in the project's
    // memory until someone presses Save. Not now sets it aside, and Claude will not draft it again.
    function memoryCard(holder, messageId, draft, state)
    {
        var card = document.createElement("div");
        card.className = "memo";
        var head = document.createElement("div");
        head.className = "memo-head";
        head.textContent = "For the project memory: " + (draft.title || "");
        var body = document.createElement("div");
        body.className = "memo-body";
        [["Problem", draft.problem], ["Cause", draft.cause], ["Solution", draft.solution]].forEach(function (pair)
        {
            if (!pair[1]) { return; }
            var p = document.createElement("div");
            var b = document.createElement("b");
            b.textContent = pair[0] + ": ";
            p.appendChild(b);
            p.appendChild(document.createTextNode(pair[1]));
            body.appendChild(p);
        });
        var foot = document.createElement("div");
        foot.className = "memo-foot";
        card.appendChild(head);
        card.appendChild(body);
        card.appendChild(foot);

        function settled(label)
        {
            foot.textContent = "";
            var note = document.createElement("span");
            note.className = "text-xs text-muted-foreground";
            note.textContent = label;
            foot.appendChild(note);
        }
        function act(action, button)
        {
            button.disabled = true;
            fetch("/chats/" + uid + "/messages/" + messageId + "/memory", { method: "POST", headers: { "Content-Type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ action: action }) })
                .then(function (res) { return res.json().then(function (j) { return { ok: res.ok, body: j }; }); })
                .then(function (r)
                {
                    if (!r.ok) { button.disabled = false; showError(r.body.error || "That did not work. Try again."); return; }
                    settled(action === "save" ? "Saved to the project memory. You can edit it on the project's Memory tab." : "Set aside. Not saved.");
                })
                .catch(function () { button.disabled = false; showError("That did not work. Check your connection and try again."); });
        }
        if (state === "saved") { settled("Saved to the project memory. You can edit it on the project's Memory tab."); }
        else if (state === "dismissed") { settled("Set aside. Not saved."); }
        else
        {
            var save = document.createElement("button");
            save.type = "button";
            save.className = "btn btn-primary btn-sm";
            save.textContent = "Save to project memory";
            save.addEventListener("click", function () { act("save", save); });
            var skip = document.createElement("button");
            skip.type = "button";
            skip.className = "btn btn-ghost btn-sm";
            skip.textContent = "Not now";
            skip.addEventListener("click", function () { act("dismiss", skip); });
            var hint = document.createElement("span");
            hint.className = "text-xs text-muted-foreground";
            hint.textContent = "Your name and today's date are added.";
            foot.appendChild(save);
            foot.appendChild(skip);
            foot.appendChild(hint);
        }
        holder.appendChild(card);
    }

    var drafted = list.querySelectorAll("[data-memory]");
    for (var d = 0; d < drafted.length; d++)
    {
        try { memoryCard(drafted[d], drafted[d].getAttribute("data-message"), JSON.parse(drafted[d].getAttribute("data-memory")), drafted[d].getAttribute("data-memory-state")); }
        catch (e) { /* a draft that cannot be read is not shown */ }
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

    // The progress box above a reply while Claude works: what is happening now, how long it has
    // been, each step so far, and Claude's own notes on its thinking as they arrive. It folds shut
    // when the answer starts and stays on the page (until a reload) so it can be opened again.
    function startWork(holder)
    {
        var began = Date.now();
        var box = document.createElement("details");
        box.className = "work";
        box.open = true;
        var summary = document.createElement("summary");
        var spin = document.createElement("span");
        spin.className = "work-spin";
        var now = document.createElement("span");
        now.className = "min-w-0 truncate";
        var time = document.createElement("span");
        time.className = "work-time";
        summary.appendChild(spin);
        summary.appendChild(now);
        summary.appendChild(time);
        var steps = document.createElement("ul");
        steps.className = "work-steps";
        var thinking = null;
        box.appendChild(summary);
        box.appendChild(steps);
        holder.appendChild(box);

        function secs() { return Math.floor((Date.now() - began) / 1000); }
        function clock(s) { return s < 60 ? s + " s" : Math.floor(s / 60) + " min " + (s % 60) + " s"; }
        var phase = "Working";
        function tick() { time.textContent = clock(secs()); }
        tick();
        var timer = setInterval(tick, 1000);
        var over = false;

        return {
            step: function (label)
            {
                var li = document.createElement("li");
                var at = document.createElement("span");
                at.textContent = secs() + " s";
                var what = document.createElement("span");
                what.textContent = label;
                li.appendChild(at);
                li.appendChild(what);
                steps.appendChild(li);
                now.textContent = label;
            },
            think: function (piece)
            {
                if (!thinking)
                {
                    this.step("Claude is thinking it through. Its notes appear below.");
                    thinking = document.createElement("div");
                    thinking.className = "work-thinking";
                    box.appendChild(thinking);
                    now.textContent = "Claude is thinking";
                }
                thinking.appendChild(document.createTextNode(piece));
                thinking.scrollTop = thinking.scrollHeight;
            },
            writing: function ()
            {
                this.step("Claude is writing the answer.");
                box.open = false;
            },
            done: function ()
            {
                if (over) { return; }
                over = true;
                clearInterval(timer);
                spin.remove();
                now.textContent = "Worked for " + clock(secs()) + ". Open to see the steps.";
                time.textContent = "";
                box.open = false;
            }
        };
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
        var picked0 = picked.length;
        picked = [];
        drawChips();
        text.value = "";
        grow();

        var holder = document.createElement("div");
        var out = document.createElement("div");
        out.className = "md";
        var work = startWork(holder);
        holder.appendChild(out);
        list.appendChild(holder);
        toBottom();
        setBusy(true);
        work.step(picked0 ? "Sending your message and " + picked0 + (picked0 === 1 ? " file." : " files.") : "Sending your message.");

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
            if (event.type === "status")
            {
                var stuck = nearBottom();
                work.step(event.text);
                if (stuck) { toBottom(); }
            }
            else if (event.type === "thinking")
            {
                var low = nearBottom();
                work.think(event.text);
                if (low) { toBottom(); }
            }
            else if (event.type === "text")
            {
                if (!raw) { work.writing(); out.classList.add("typing"); }
                raw += event.text;
                if (!pending) { pending = true; setTimeout(paint, 80); }
            }
            else if (event.type === "user")
            {
                work.step("Message saved.");
                if (event.problems && event.problems.length) { showError("Not attached: " + event.problems.join(" ")); }
            }
            else if (event.type === "done")
            {
                raw = event.full || raw;
                work.done();
                out.classList.remove("typing");
                render(out, raw, true);
                if (event.memory) { memoryCard(holder, event.id, event.memory, "draft"); toBottom(); }
                var pages = out.querySelectorAll("[data-preview]");
                if (pages.length) { pages[pages.length - 1].click(); }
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
                work.done();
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
                    work.done();
                    out.classList.remove("typing");
                    if (raw) { render(out, raw, true); } else { holder.remove(); }
                    showError("The connection was lost before the reply finished. Reload the page to see what was saved.");
                }
            })
            .catch(function ()
            {
                work.done();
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
