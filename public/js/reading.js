// Files tab: keeps "Reading scanned pages: N of M" up to date while the server reads a scanned
// PDF, and reloads the list when a file is finished.
(function ()
{
    var badges = document.querySelectorAll("[data-reading]");
    if (!badges.length) { return; }
    var url = document.getElementById("files-list").getAttribute("data-reading-url");

    function check()
    {
        fetch(url, { headers: { "Accept": "application/json" } })
            .then(function (res) { return res.ok ? res.json() : null; })
            .then(function (data)
            {
                if (!data) { return; }
                var open = {};
                data.files.forEach(function (f) { open[f.uid] = f; });
                var finished = false;
                for (var i = 0; i < badges.length; i++)
                {
                    var f = open[badges[i].getAttribute("data-reading")];
                    if (!f) { finished = true; continue; }
                    badges[i].querySelector("[data-done]").textContent = f.done;
                }
                if (finished) { location.reload(); return; }
                setTimeout(check, 5000);
            })
            .catch(function () { setTimeout(check, 15000); });
    }
    setTimeout(check, 5000);
})();
