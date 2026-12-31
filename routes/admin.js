import express from "express";
import { requireAdmin } from "../middleware/admin.js";
import {
  getAllConversations,
  getMessagesByOrder,
} from "../controllers/adminController.js";
import { protect } from "../middleware/auth.js";

const router = express.Router();

router.get(
  "/conversations",
  protect,
  requireAdmin,
  getAllConversations
);

router.get(
  "/conversations/:orderId",
  protect,
  requireAdmin,
  getMessagesByOrder
);

export default router;