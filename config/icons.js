// Lucide icons as inline SVG: icon("folder") or icon("folder", "size-5"). The markup comes from
// config/icons.json, written by scripts/build-vendor.js.
const icons = require("./icons.json");

function icon(name, cls)
{
    const inner = icons[name] || icons.info;
    return "<svg class=\"icon " + (cls || "size-4") + "\" xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\">" + inner + "</svg>";
}

module.exports = icon;
