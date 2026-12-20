// Copies the browser libraries and fonts the pages use into public/, and writes config/icons.json
// (the Lucide icons the views use, as SVG inner markup). Run after changing the list below or
// updating a package: npm run build:vendor. The outputs are committed, so the server never builds.
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const nm = (p) => path.join(root, "node_modules", p);
const pub = (p) => path.join(root, "public", p);

const COPY =
[
    ["marked/lib/marked.umd.js", "vendor/marked.umd.js"],
    ["dompurify/dist/purify.min.js", "vendor/purify.min.js"],
    ["@highlightjs/cdn-assets/highlight.min.js", "vendor/highlight.min.js"],
    ["@highlightjs/cdn-assets/styles/github.min.css", "vendor/hljs-light.min.css"],
    ["@highlightjs/cdn-assets/styles/github-dark.min.css", "vendor/hljs-dark.min.css"]
];

// name used in the views -> Lucide icon file.
const ICONS =
{
    "message-square": "message-square", folder: "folder", users: "users", dollar: "circle-dollar-sign", cpu: "cpu", settings: "settings", mail: "mail",
    plus: "plus", menu: "panel-left", sun: "sun", moon: "moon", "log-out": "log-out", user: "user", share: "share-2", trash: "trash-2", pencil: "pencil",
    send: "arrow-up", paperclip: "paperclip", copy: "copy", check: "check", x: "x", file: "file-text", image: "image", upload: "upload", download: "download",
    search: "search", "chevron-right": "chevron-right", "chevron-down": "chevron-down", alert: "triangle-alert", info: "info", key: "key-round", lock: "lock",
    sparkles: "sparkles", more: "ellipsis", "folder-open": "folder-open", refresh: "refresh-cw", star: "star", "arrow-left": "arrow-left", loader: "loader-circle"
};

for (const [from, to] of COPY)
{
    fs.mkdirSync(path.dirname(pub(to)), { recursive: true });
    fs.copyFileSync(nm(from), pub(to));
}

const icons = {};
for (const [name, file] of Object.entries(ICONS))
{
    const svg = fs.readFileSync(nm("lucide-static/icons/" + file + ".svg"), "utf8");
    icons[name] = svg.replace(/<!--[\s\S]*?-->/g, "").replace(/<svg[\s\S]*?>/, "").replace("</svg>", "").replace(/\s*\n\s*/g, "").trim();
}
fs.writeFileSync(path.join(root, "config", "icons.json"), JSON.stringify(icons, null, 1) + "\n");
console.log("copied " + COPY.length + " files, wrote " + Object.keys(icons).length + " icons");
