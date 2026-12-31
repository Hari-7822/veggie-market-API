import Message from "../models/Message.js";
import Order from "../models/Order.js";

export const getAllConversations = async (req, res) => {
  try {
    const conversations = await Message.aggregate([
      {
        $group: {
          _id: "$order",
          lastMessage: { $last: "$message" },
          updatedAt: { $last: "$createdAt" },
        },
      },
      { $sort: { updatedAt: -1 } },
    ]);

    res.json({
      success: true,
      data: conversations,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

export const getMessagesByOrder = async (req, res) => {
  try {
    const { orderId } = req.params;

    const messages = await Message.find({ order: orderId })
      .sort({ createdAt: 1 })
      .populate({
        path: "order",
        select: "customer totalAmount",
      });

    res.json({
      success: true,
      data: messages,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};