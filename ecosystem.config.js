const path = require("path");

// One process: the web app. It also migrates and seeds at boot (app.js).
module.exports =
{
    apps:
    [
        {
            name: "web",
            script: path.join(__dirname, "app.js"),
            cwd: __dirname,          // dotenv reads .env from here
            instances: 1,
            exec_mode: "fork",
            max_memory_restart: "1G"     // a 200 MB zip is read into memory while it is unpacked
        }
    ]
};
