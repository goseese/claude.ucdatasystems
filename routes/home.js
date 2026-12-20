const express = require("express");
const { requireLogin } = require("../middleware/auth");

const router = express.Router();

router.get("/", requireLogin, (req, res) => res.redirect("/chats"));
router.get("/home", requireLogin, (req, res) => res.redirect("/chats"));

module.exports = router;
