// Project file upload: posts the chosen or dropped files and reloads the list when they are in.
(function ()
{
    var box = document.getElementById("uploader");
    if (!box) { return; }
    var input = document.getElementById("upload-input");
    var drop = document.getElementById("drop");
    var status = document.getElementById("upload-status");
    var csrf = document.querySelector("meta[name=csrf-token]").getAttribute("content");
    var maxBytes = Number(box.getAttribute("data-max")) * 1024 * 1024;
    var busy = false;

    function say(message, bad)
    {
        status.hidden = false;
        status.className = "mt-3 text-sm " + (bad ? "text-destructive" : "text-muted-foreground");
        status.textContent = message;
    }

    function upload(files)
    {
        if (busy || !files.length) { return; }
        var data = new FormData();
        for (var i = 0; i < files.length; i++)
        {
            if (files[i].size > maxBytes) { say(files[i].name + " is larger than " + box.getAttribute("data-max") + " MB.", true); return; }
            data.append("files", files[i], files[i].name);
        }
        busy = true;
        say("Uploading and reading " + files.length + " file" + (files.length === 1 ? "" : "s") + ". Large manuals can take a minute...");
        var xhr = new XMLHttpRequest();
        xhr.open("POST", box.getAttribute("data-url"));
        xhr.setRequestHeader("x-csrf-token", csrf);
        xhr.upload.onprogress = function (e)
        {
            if (e.lengthComputable && e.loaded < e.total) { say("Uploading... " + Math.round(e.loaded / e.total * 100) + "%"); }
            else { say("Reading the files. Large manuals can take a minute..."); }
        };
        xhr.onload = function ()
        {
            busy = false;
            var r = null;
            try { r = JSON.parse(xhr.responseText); } catch (e) { /* not JSON: a proxy or error page */ }
            if (xhr.status === 413) { say("The upload is too large.", true); return; }
            if (!r || xhr.status >= 400) { say((r && r.error) || "The upload failed. Try again.", true); return; }
            if (r.errors && r.errors.length)
            {
                say(r.added + " added. Problems: " + r.errors.join(" "), true);
                if (r.added) { setTimeout(function () { location.reload(); }, 6000); }
                return;
            }
            if (r.reading && r.reading.length)
            {
                var names = r.reading.map(function (f) { return f.name + " (" + f.pages + " pages)"; }).join(", ");
                say("Uploaded. " + names + " is a scanned document, so its pages are now being read one by one. That takes a while. Progress shows in the list below.");
                setTimeout(function () { location.reload(); }, 4000);
                return;
            }
            location.reload();
        };
        xhr.onerror = function () { busy = false; say("The upload failed. Check your connection and try again.", true); };
        xhr.send(data);
    }

    input.addEventListener("change", function () { upload(input.files); });
    drop.addEventListener("dragover", function (e) { e.preventDefault(); drop.classList.add("bg-muted/40"); });
    drop.addEventListener("dragleave", function () { drop.classList.remove("bg-muted/40"); });
    drop.addEventListener("drop", function (e)
    {
        e.preventDefault();
        drop.classList.remove("bg-muted/40");
        if (e.dataTransfer && e.dataTransfer.files.length) { upload(e.dataTransfer.files); }
    });
})();
