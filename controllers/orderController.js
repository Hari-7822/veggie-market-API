import Order from "../models/Order.js";
import Inventory from "../models/Inventory.js";
import User from "../models/User.js";
import Vegetable from "../models/Vegetable.js";
import { getCache, setCache, clearCache, TTL } from "../utils/cache.js";
import { sendOrderConfirmedMessage } from "../services/whatsappService.js";
import SystemSetting from "../models/SystemSetting.js";

/** Compute total weight in kg for a given quantity, sellingQuantity, sellingUnit, and vegetable unit. */
function computeWeightKg(quantity, sellingQuantity, sellingUnit, vegUnit) {
  if (sellingQuantity && sellingUnit) {
    if (sellingUnit === 'kg') return quantity * sellingQuantity;
    if (sellingUnit === 'g')  return (quantity * sellingQuantity) / 1000;
  }
  // Fallback to the vegetable's base unit if no selling info
  if (vegUnit === 'kg')   return quantity; // 1 qty = 1 kg
  if (vegUnit === 'gram') return quantity / 1000;
  return null; // piece/bunch/dozen — no weight
}

/** Bust every cache namespace touched by order state changes. */
function invalidateOrderCaches(userId) {
  clearCache("orders:admin");
  clearCache(`orders:user:${userId}`);
  clearCache("orders:daily");
  clearCache("orders:upcoming");
  clearCache("inventory:"); // stock levels change on order create/cancel
  clearCache("vegetables:"); // vegetable list embeds stock
  clearCache(`billing:current:${userId}`);
  clearCache("billing:payment_status");
}

export const getOrders = async (req, res) => {
  try {
    const isAdmin = req.user.role === "admin";
    const cacheKey = isAdmin
      ? `orders:admin:status:${req.query.status || "all"}`
      : `orders:user:${req.user.id}:status:${req.query.status || "all"}`;

    const cached = getCache(cacheKey);
    if (cached) return res.status(200).json(cached);

    let query = {};
    if (!isAdmin) query.customer = req.user.id;
    if (req.query.status) query.status = req.query.status;
    const orders = await Order.find(query)
      .populate("customer", "name email phone")
      .populate("items.vegetable", "name unit imageUrl")
      .sort({ orderDate: -1 });

    const result = { success: true, count: orders.length, data: orders };
    setCache(cacheKey, result, TTL.SHORT);
    res.status(200).json(result);
  } catch (error) {
    res
      .status(500)
      .json({
        success: false,
        message: "Error fetching orders",
        error: error.message,
      });
  }
};

export const getOrderById = async (req, res) => {
  try {
    const cacheKey = `orders:id:${req.params.id}`;
    const cached = getCache(cacheKey);
    if (cached) {
      // Still enforce auth even on cache hit
      if (
        req.user.role !== "admin" &&
        cached.data.customer._id.toString() !== req.user.id
      ) {
        return res
          .status(403)
          .json({
            success: false,
            message: "Not authorized to view this order",
          });
      }
      return res.status(200).json(cached);
    }

    const order = await Order.findById(req.params.id)
      .populate("customer", "name email phone")
      .populate("items.vegetable", "name category unit imageUrl");
    if (!order)
      return res
        .status(404)
        .json({ success: false, message: "Order not found" });
    if (
      req.user.role !== "admin" &&
      order.customer._id.toString() !== req.user.id
    ) {
      return res
        .status(403)
        .json({ success: false, message: "Not authorized to view this order" });
    }

    const result = { success: true, data: order };
    setCache(cacheKey, result, TTL.SHORT);
    res.status(200).json(result);
  } catch (error) {
    res
      .status(500)
      .json({
        success: false,
        message: "Error fetching order",
        error: error.message,
      });
  }
};

export const createOrder = async (req, res) => {
  try {
    const { items, deliveryAddress, paymentMethod, notes } = req.body;

    // 1. Check for an existing unsettled order
    let existingOrder = await Order.findOne({
      customer: req.user.id,
      status: { $in: ['pending', 'confirmed'] }
    });

    const oldItemsMap = new Map();
    if (existingOrder) {
      existingOrder.items.forEach(i => oldItemsMap.set(i.vegetable.toString(), i.quantity));
    }

    const orderItems = [];
    let totalAmount = 0;
    const inventoryUpdates = [];

    // 2. Process requested items & validate stock (with delta from existing order)
    for (let item of items) {
      const inventory = await Inventory.findOne({
        vegetable: item.vegetable,
      }).populate("vegetable");

      if (!inventory) {
        return res.status(404).json({
          success: false,
          message: `Inventory not found for vegetable ID ${item.vegetable}`,
        });
      }

      const oldQty = oldItemsMap.get(item.vegetable.toString()) || 0;
      const diff = item.quantity - oldQty;

      if (diff > 0 && inventory.stockQuantity < diff) {
        return res.status(400).json({
          success: false,
          message: `Insufficient stock for ${inventory.vegetable.name}. Available: ${inventory.stockQuantity}, Need: ${diff} more (Total Requested: ${item.quantity})`,
        });
      }

      const subtotal = inventory.price * item.quantity;
      orderItems.push({
        vegetable: item.vegetable,
        quantity: item.quantity,
        priceAtPurchase: inventory.price,
        subtotal,
      });

      totalAmount += subtotal;
      inventoryUpdates.push({ inventory, diff });
      
      oldItemsMap.delete(item.vegetable.toString()); // Track as processed
    }

    // 3. Process items removed from the basket (restore full oldQty to stock)
    for (let [vegId, oldQty] of oldItemsMap.entries()) {
      const inventory = await Inventory.findOne({ vegetable: vegId });
      if (inventory) {
        inventoryUpdates.push({ inventory, diff: -oldQty }); // -oldQty means adding to stock
      }
    }

    // 4. Apply all inventory updates safely now that validation passed
    for (let { inventory, diff } of inventoryUpdates) {
      inventory.stockQuantity -= diff;
      await inventory.save();
    }

    // 5. Calculate default delivery date skipping today and tomorrow
    let defaultDeliveryDate = new Date();
    defaultDeliveryDate.setHours(0, 0, 0, 0);
    defaultDeliveryDate.setDate(defaultDeliveryDate.getDate() + 2);
    
    try {
      const cacheKey = 'settings:weeklyDeliveryDates:parsed';
      let cachedDates = getCache(cacheKey);
      if (!cachedDates) {
        const setting = await SystemSetting.findOne({ key: 'weeklyDeliveryDates' });
        if (setting && setting.value && Array.isArray(setting.value)) {
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          cachedDates = setting.value.map(d => new Date(d)).filter(d => d >= today).sort((a, b) => a - b);
          setCache(cacheKey, cachedDates, TTL.MEDIUM);
        }
      }
      if (cachedDates && cachedDates.length > 0) {
        const validDates = cachedDates.filter(d => d >= defaultDeliveryDate);
        if (validDates.length > 0) defaultDeliveryDate = validDates[0];
      }
    } catch (err) {
      console.error('Error fetching global delivery dates:', err.message);
    }

    // 6. Upsert the order
    let order;
    let isUpdate = false;
    if (existingOrder) {
      existingOrder.items = orderItems;
      existingOrder.totalAmount = totalAmount;
      existingOrder.deliveryAddress = deliveryAddress;
      existingOrder.paymentMethod = paymentMethod;
      existingOrder.notes = notes;
      if (!existingOrder.deliveryDate) {
        existingOrder.deliveryDate = defaultDeliveryDate;
      }
      order = await existingOrder.save();
      isUpdate = true;
    } else {
      order = await Order.create({
        customer: req.user.id,
        items: orderItems,
        totalAmount,
        deliveryAddress,
        paymentMethod,
        notes,
        deliveryDate: defaultDeliveryDate,
      });
    }

    // 7. Populate for response and SMS
    await order.populate([
      { path: "items.vegetable", select: "name unit imageUrl" },
      { path: "customer", select: "name phone" },
    ]);

    // 8. Update the user's subscription payment preference
    const user = await User.findById(req.user.id);
    if (user && user.subscription && user.subscription.isActive) {
      user.subscription.paymentMethod = (paymentMethod === 'upi' || paymentMethod === 'online') ? 'UPI' : 'COD';
      await user.save();
    }

    invalidateOrderCaches(req.user.id);

    res.status(201).json({
      success: true,
      message: "Order placed successfully",
      data: order,
    });

    sendOrderConfirmedMessage(order.customer.phone, {
      name: order.customer.name,
      orderId: order._id,
      items: order.items.map(item => ({
        name: item.vegetable.name,
        quantity: item.quantity,
      })),
      amount: order.totalAmount,
      address: [order.deliveryAddress.flatNo, order.deliveryAddress.apartmentName, order.deliveryAddress.street, order.deliveryAddress.city, order.deliveryAddress.state, order.deliveryAddress.zipCode].filter(Boolean).join(', '),
      payment: order.paymentMethod,
    }).catch((e) =>
      console.error("[WhatsApp] order_confirmed_v2 message failed:", e.message)
    );

  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error creating order",
      error: error.message,
    });
  }
};

export const updateOrderStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const order = await Order.findById(req.params.id);
    if (!order)
      return res
        .status(404)
        .json({ success: false, message: "Order not found" });
    order.status = status;
    if (status === "delivered") {
      order.deliveryDate = Date.now();
      order.paymentStatus = "paid";
    }
    await order.save();
    invalidateOrderCaches(order.customer.toString());
    clearCache(`orders:id:${req.params.id}`);
    
    await order.populate([
      { path: "customer", select: "name email phone" },
      { path: "items.vegetable", select: "name unit imageUrl" }
    ]);
    
    res
      .status(200)
      .json({
        success: true,
        message: "Order status updated successfully",
        data: order,
      });
  } catch (error) {
    res
      .status(500)
      .json({
        success: false,
        message: "Error updating order status",
        error: error.message,
      });
  }
};

export const cancelOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order)
      return res
        .status(404)
        .json({ success: false, message: "Order not found" });
    if (req.user.role !== "admin" && order.customer.toString() !== req.user.id)
      return res
        .status(403)
        .json({
          success: false,
          message: "Not authorized to cancel this order",
        });
    if (!["pending", "confirmed"].includes(order.status))
      return res
        .status(400)
        .json({
          success: false,
          message: "Cannot cancel order in current status",
        });
    for (let item of order.items) {
      const inventory = await Inventory.findOne({ vegetable: item.vegetable });
      if (inventory) {
        inventory.stockQuantity += item.quantity;
        await inventory.save();
      }
    }
    order.status = "cancelled";
    await order.save();
    invalidateOrderCaches(order.customer.toString());
    clearCache(`orders:id:${req.params.id}`);
    res
      .status(200)
      .json({
        success: true,
        message: "Order cancelled successfully",
        data: order,
      });
  } catch (error) {
    res
      .status(500)
      .json({
        success: false,
        message: "Error cancelling order",
        error: error.message,
      });
  }
};

export const getDailyRequirements = async (req, res) => {
  try {
    const { date } = req.query;
    // Normalize to UTC midnight: strip time/offset so IST timezone from Flutter doesn't shift the day
    const dateStr = date ? date.split('T')[0] : new Date().toISOString().split('T')[0];
    const targetDate = new Date(`${dateStr}T00:00:00.000Z`);

    const cacheKey = `orders:daily:${dateStr}`;
    const cached = getCache(cacheKey);
    if (cached) return res.status(200).json(cached);

    const nextDay = new Date(targetDate);
    nextDay.setUTCDate(targetDate.getUTCDate() + 1);

    const subscriptionRequirements = await User.aggregate([
      {
        $match: {
          "subscription.isActive": true,
          "subscription.nextDeliveryDate": { $gte: targetDate, $lt: nextDay },
        },
      },
      { $unwind: "$subscription.recurringBasket" },
      {
        $group: {
          _id: "$subscription.recurringBasket.vegetable",
          quantity: { $sum: "$subscription.recurringBasket.quantity" },
        },
      },
    ]);

    const orderRequirements = await Order.aggregate([
      {
        $match: {
          status: { $in: ["pending", "confirmed", "preparing"] },
          $or: [{ deliveryDate: { $gte: targetDate, $lt: nextDay } }],
        },
      },
      { $unwind: "$items" },
      {
        $group: {
          _id: "$items.vegetable",
          quantity: { $sum: "$items.quantity" },
        },
      },
    ]);

    const combined = {};
    subscriptionRequirements.forEach((item) => {
      const id = item._id.toString();
      combined[id] = (combined[id] || 0) + item.quantity;
    });
    orderRequirements.forEach((item) => {
      const id = item._id.toString();
      combined[id] = (combined[id] || 0) + item.quantity;
    });

    const result = [];
    for (const [vegeId, qty] of Object.entries(combined)) {
      const vegetable =
        await Vegetable.findById(vegeId).select("name unit imageUrl");
      if (vegetable) {
        // Look up inventory for sellingQuantity/sellingUnit
        const inv = await Inventory.findOne({ vegetable: vegeId }).select(
          "sellingQuantity sellingUnit"
        );
        const sellingQuantity = inv?.sellingQuantity || null;
        const sellingUnit = inv?.sellingUnit || null;
        const totalWeightKg = computeWeightKg(
          qty, sellingQuantity, sellingUnit, vegetable.unit
        );
        result.push({
          vegetable: {
            ...vegetable.toObject(),
            sellingQuantity,
            sellingUnit,
          },
          totalQuantity: qty,
          totalWeightKg,
          breakdown: {
            subscription:
              subscriptionRequirements.find((i) => i._id.toString() === vegeId)
                ?.quantity || 0,
            orders:
              orderRequirements.find((i) => i._id.toString() === vegeId)
                ?.quantity || 0,
          },
        });
      }
    }

    const response = { success: true, date: targetDate, data: result };
    setCache(cacheKey, response, TTL.SHORT);
    res.status(200).json(response);
  } catch (error) {
    res
      .status(500)
      .json({
        success: false,
        message: "Error calculating requirements",
        error: error.message,
      });
  }
};

export const getUpcomingDeliveries = async (req, res) => {
  try {
    const { date } = req.query;
    // Normalize to UTC midnight: strip time/offset so IST timezone from Flutter doesn't shift the day
    const dateStr = date ? date.split('T')[0] : new Date().toISOString().split('T')[0];
    const targetDate = new Date(`${dateStr}T00:00:00.000Z`);

    const cacheKey = `orders:upcoming:${dateStr}`;
    const cached = getCache(cacheKey);
    if (cached) return res.status(200).json(cached);

    const nextDay = new Date(targetDate);
    nextDay.setUTCDate(targetDate.getUTCDate() + 1);

    const subscriptionDeliveries = await User.aggregate([
      {
        $match: {
          "subscription.isActive": true,
          "subscription.nextDeliveryDate": { $gte: targetDate, $lt: nextDay },
        },
      },
      {
        $project: {
          name: 1,
          email: 1,
          phone: 1,
          items: "$subscription.recurringBasket",
          address: { $arrayElemAt: ["$addresses", 0] },
        },
      },
      { $unwind: { path: "$items", preserveNullAndEmptyArrays: false } },
      {
        $lookup: {
          from: "vegetables",
          localField: "items.vegetable",
          foreignField: "_id",
          as: "items.vegetableInfo",
        },
      },
      {
        $addFields: {
          "items.vegetableInfo": { $arrayElemAt: ["$items.vegetableInfo", 0] },
        },
      },
      {
        $group: {
          _id: "$_id",
          name: { $first: "$name" },
          email: { $first: "$email" },
          phone: { $first: "$phone" },
          address: { $first: "$address" },
          items: { $push: "$items" },
        },
      },
    ]);

    const orderDeliveries = await Order.find({
      status: { $in: ["pending", "confirmed", "preparing"] },
      $or: [{ deliveryDate: { $gte: targetDate, $lt: nextDay } }],
    })
      .populate("customer", "name email phone")
      .populate("items.vegetable", "name unit price");

    // Collect all unique veggie IDs so we can batch-lookup Inventory for selling info.
    const allVegIds = new Set();
    subscriptionDeliveries.forEach((sub) => {
      sub.items.forEach((item) => {
        if (item.vegetableInfo?._id) allVegIds.add(item.vegetableInfo._id.toString());
      });
    });
    orderDeliveries.forEach((order) => {
      order.items.forEach((item) => {
        if (item.vegetable?._id) allVegIds.add(item.vegetable._id.toString());
      });
    });

    // Batch-fetch Inventory records for sellingQuantity / sellingUnit
    const inventories = await Inventory.find(
      { vegetable: { $in: Array.from(allVegIds) } },
    ).select("vegetable sellingQuantity sellingUnit");
    const invMap = {};
    inventories.forEach((inv) => {
      invMap[inv.vegetable.toString()] = {
        sellingQuantity: inv.sellingQuantity || null,
        sellingUnit: inv.sellingUnit || null,
      };
    });

    const userReports = [];
    subscriptionDeliveries.forEach((sub) => {
      const userItems = sub.items.map((item) => {
        const vegId = item.vegetableInfo?._id?.toString();
        const inv = vegId ? invMap[vegId] : null;
        const vegUnit = item.vegetableInfo?.unit || "";
        const wt = computeWeightKg(
          item.quantity,
          inv?.sellingQuantity, inv?.sellingUnit,
          vegUnit,
        );
        return {
          vegetableName: item.vegetableInfo?.name || "Unknown",
          quantity: item.quantity,
          unit: vegUnit,
          sellingQuantity: inv?.sellingQuantity || null,
          sellingUnit: inv?.sellingUnit || null,
          weightKg: wt,
          type: "Subscription",
        };
      });
      if (userItems.length > 0)
        userReports.push({
          userName: sub.name,
          userPhone: sub.phone,
          userAddress: sub.address
            ? [sub.address.flatNo, sub.address.apartmentName, sub.address.street, sub.address.city, sub.address.zipCode].filter(Boolean).join(', ')
            : "No Address",
          items: userItems,
        });
    });
    orderDeliveries.forEach((order) => {
      const orderItems = order.items.map((item) => {
        const vegId = item.vegetable?._id?.toString();
        const inv = vegId ? invMap[vegId] : null;
        const vegUnit = item.vegetable?.unit || "";
        const wt = computeWeightKg(
          item.quantity,
          inv?.sellingQuantity, inv?.sellingUnit,
          vegUnit,
        );
        return {
          vegetableName: item.vegetable?.name || "Unknown",
          quantity: item.quantity,
          unit: vegUnit,
          sellingQuantity: inv?.sellingQuantity || null,
          sellingUnit: inv?.sellingUnit || null,
          weightKg: wt,
          type: "Order",
        };
      });
      const customerPhone = order.customer?.phone || "Unknown Phone";
      const existingEntry = userReports.find(
        (r) => r.userPhone === customerPhone && r.userPhone !== "Unknown Phone"
      );
      if (existingEntry) {
        existingEntry.items.push(...orderItems);
      } else {
        userReports.push({
          userName: order.customer?.name || "Unknown Customer",
          userPhone: customerPhone,
          userAddress: order.deliveryAddress
            ? [order.deliveryAddress.flatNo, order.deliveryAddress.apartmentName, order.deliveryAddress.street, order.deliveryAddress.city, order.deliveryAddress.zipCode].filter(Boolean).join(', ')
            : "No Address",
          items: orderItems,
        });
      }
    });

    // Product summary: now includes total weight alongside total quantity
    const productSummary = {};
    let grandTotalWeightKg = 0;
    userReports.forEach((report) => {
      report.items.forEach((item) => {
        const key = `${item.vegetableName} (${item.unit})`;
        if (!productSummary[key]) {
          productSummary[key] = { totalQty: 0, totalWeightKg: null };
        }
        productSummary[key].totalQty += item.quantity;
        if (item.weightKg !== null) {
          productSummary[key].totalWeightKg =
            (productSummary[key].totalWeightKg || 0) + item.weightKg;
          grandTotalWeightKg += item.weightKg;
        }
      });
    });

    const response = {
      success: true,
      date: targetDate,
      userReports,
      productSummary,
      grandTotalWeightKg,
    };
    setCache(cacheKey, response, TTL.SHORT);
    res.status(200).json(response);
  } catch (error) {
    res
      .status(500)
      .json({
        success: false,
        message: "Error fetching upcoming deliveries",
        error: error.message,
      });
  }
};
