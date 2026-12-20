const express = require("express");

const router = express.Router();

router.use("/", require("./auth"));
router.use("/profile", require("./profile"));
router.use("/admin", require("./admin"));
router.use("/chats", require("./chats"));
router.use("/projects", require("./projects"));
router.use("/", require("./home"));

module.exports = router;
