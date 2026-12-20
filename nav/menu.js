// The sidebar menu. resolve(path, user) returns the sections a user may see, with the item for
// the current page marked active. Icons are Lucide icon names (views/partials/icon.ejs).
const SECTIONS =
[
    {
        label: null,
        items:
        [
            { label: "Chats", path: "/chats", icon: "message-square" },
            { label: "Projects", path: "/projects", icon: "folder" }
        ]
    },
    {
        label: "Administration", superadmin: true,
        items:
        [
            { label: "Users", path: "/admin/users", icon: "users" },
            { label: "Usage and cost", path: "/admin/usage", icon: "dollar" },
            { label: "Models", path: "/admin/models", icon: "cpu" },
            { label: "Settings", path: "/admin/settings", icon: "settings" },
            { label: "Email log", path: "/admin/email-log", icon: "mail" }
        ]
    }
];

function resolve(path, user)
{
    if (!user) { return []; }
    return SECTIONS
        .filter((s) => !s.superadmin || user.is_superadmin)
        .map((s) => ({ label: s.label, items: s.items.map((i) => Object.assign({}, i, { active: path === i.path || path.startsWith(i.path + "/") })) }));
}

module.exports = { resolve };
