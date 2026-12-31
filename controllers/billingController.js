import crypto from 'crypto';
import Razorpay from 'razorpay';
import Order from '../models/Order.js';
import Inventory from '../models/Inventory.js';
import User from '../models/User.js';
import SystemSetting from '../models/SystemSetting.js';
import { getCache, setCache, clearCache, deleteCache, TTL } from '../utils/cache.js';

/**
 * Returns the human-readable unit label for an order item.
 * Prefers the inventory's selling info (e.g. "500g", "2 kg") over the
 * vegetable's base unit ("kg", "gram", etc.).
 */
function resolveUnitLabel(vegUnit, sellingQuantity, sellingUnit) {
    if (sellingQuantity && sellingUnit) {
        // e.g. sellingQuantity=500, sellingUnit='g'  → "500g"
        // e.g. sellingQuantity=1,   sellingUnit='kg' → "1 kg"
        const sep = sellingUnit === 'g' || sellingUnit === 'kg' ? '' : ' ';
        return `${sellingQuantity}${sep}${sellingUnit}`;
    }
    return vegUnit || 'pcs';
}

/**
 * Batch-fetch inventory records for a set of vegetable IDs.
 * Returns a map { vegetableId: { sellingQuantity, sellingUnit } }.
 */
async function buildInvMap(vegetableIds) {
    const invs = await Inventory.find(
        { vegetable: { $in: Array.from(vegetableIds) } },
    ).select('vegetable sellingQuantity sellingUnit');
    const map = {};
    invs.forEach(inv => {
        map[inv.vegetable.toString()] = {
            sellingQuantity: inv.sellingQuantity || null,
            sellingUnit: inv.sellingUnit || null,
        };
    });
    return map;
}

function getRazorpay() {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
        throw new Error('Razorpay keys are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in your environment.');
    }
    return new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID.trim(),
        key_secret: process.env.RAZORPAY_KEY_SECRET.trim(),
    });
}

export const getCurrentBilling = async (req, res) => {
    try {
        const cacheKey = `billing:current:${req.user.id}`;
        const cached = getCache(cacheKey);
        if (cached) return res.json(cached);

        let paymentSetting = await SystemSetting.findOne({ key: 'isWeekendPaymentEnabled' });
        let isWeekendPaymentEnabled = false;
        
        const user = await User.findById(req.user.id).populate({
            path: 'subscription.recurringBasket.vegetable',
            select: 'name price unit imageUrl'
        });

        if (user.isPayNowEnabled !== undefined && user.isPayNowEnabled !== null) {
             // User-specific override
             isWeekendPaymentEnabled = user.isPayNowEnabled;
        } else if (paymentSetting && paymentSetting.value !== undefined) {
             // Global setting
            if (typeof paymentSetting.value === 'string') {
                isWeekendPaymentEnabled = paymentSetting.value.toLowerCase() === 'true';
            } else {
                isWeekendPaymentEnabled = !!paymentSetting.value;
            }
        }



        let nextDelivery = null;
        if (user.subscription && user.subscription.isActive) {
            // Use the canonical nextDeliveryDate from the subscription system
            let nextDate = user.subscription.nextDeliveryDate
                ? new Date(user.subscription.nextDeliveryDate)
                : null;

            // Fallback: read global delivery calendar if nextDeliveryDate is not set
            if (!nextDate) {
                const todayFallback = new Date(); todayFallback.setHours(0, 0, 0, 0);
                const setting = await SystemSetting.findOne({ key: 'weeklyDeliveryDates' });
                if (setting?.value && Array.isArray(setting.value)) {
                    const futureDates = setting.value
                        .map(d => new Date(d))
                        .filter(d => d >= todayFallback)
                        .sort((a, b) => a - b);
                    nextDate = futureDates[0] || null;
                }
            }

            nextDelivery = nextDate ? {
                date: nextDate.toLocaleDateString('en-US', {
                    weekday: 'long', month: 'short', day: 'numeric'
                }),
                address: (() => {
                    const addr = user.addresses.find(a => a.isDefault);
                    if (!addr) return 'Default Address';
                    return [addr.flatNo, addr.apartmentName, addr.street, addr.city, addr.zipCode].filter(Boolean).join(', ');
                })(),
                items: user.subscription.recurringBasket
            } : null;
        }

        const today = new Date();
        const currentDay = today.getDay();
        const startOfWeek = new Date(today);
        startOfWeek.setDate(today.getDate() - (currentDay === 0 ? 6 : currentDay - 1));
        startOfWeek.setHours(0, 0, 0, 0);
        const endOfWeek = new Date(startOfWeek);
        endOfWeek.setDate(startOfWeek.getDate() + 6);
        endOfWeek.setHours(23, 59, 59, 999);

        const upcomingOrders = await Order.find({
            customer: req.user.id,
            status: { $ne: 'cancelled' },
            $or: [
                { deliveryDate: { $gte: startOfWeek, $lte: endOfWeek } },
                { orderDate: { $gte: startOfWeek, $lte: endOfWeek } }
            ]
        }).populate('items.vegetable', 'name unit');

        // Build inventory map to get the correct selling unit (e.g. "500g")
        const vegIds = new Set();
        upcomingOrders.forEach(o => o.items.forEach(i => { if (i.vegetable?._id) vegIds.add(i.vegetable._id.toString()); }));
        const invMap = await buildInvMap(vegIds);

        // Only require payment for orders that have actually been delivered
        const unpaidOrders = upcomingOrders.filter(order => order.paymentStatus === 'pending' && order.status === 'delivered');
        const totalAmount = unpaidOrders.reduce((sum, order) => sum + order.totalAmount, 0);

        const breakdown = upcomingOrders.map(order => {
            const statusStr = order.status.charAt(0).toUpperCase() + order.status.slice(1).replace(/_/g, ' ');
            const paymentStr = order.paymentStatus === 'paid' ? ' (Paid)' : '';
            return {
                dow: new Date(order.deliveryDate || order.orderDate).toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase(),
                title: `${new Date(order.deliveryDate || order.orderDate).toLocaleDateString('en-US', { weekday: 'long' })} Delivery${paymentStr}`,
                status: `${new Date(order.deliveryDate || order.orderDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} • ${statusStr}`,
                amount: order.totalAmount,
                orderId: order._id,
                date: new Date(order.deliveryDate || order.orderDate).toISOString(),
                paymentId: order.razorpayPaymentId || order._id,
                items: order.items.map(item => {
                    const vegId = item.vegetable?._id?.toString();
                    const inv = vegId ? invMap[vegId] : null;
                    const unitLabel = resolveUnitLabel(item.vegetable?.unit, inv?.sellingQuantity, inv?.sellingUnit);
                    return {
                        name: item.vegetable?.name || 'Deleted Item',
                        quantity: item.quantity,
                        unit: unitLabel,
                        price: item.priceAtPurchase,
                        subtotal: item.subtotal,
                    };
                })
            };
        });

        const currentInvoice = totalAmount > 0 ? {
            amount: totalAmount,
            dueDate: isWeekendPaymentEnabled ? 'DUE NOW' : 'DUE SUNDAY',
            orders: unpaidOrders.map(o => ({ orderId: o._id.toString() })),
        } : null;

        // Fetch global fees for weekly summary calculations
        let globalFees = { deliveryFee: 0, shippingFee: 0, packagingFee: 0, platformFee: 0 };
        try {
            const feeSetting = await SystemSetting.findOne({ key: 'additionalFees' });
            if (feeSetting && feeSetting.value) { globalFees = { ...globalFees, ...feeSetting.value }; }
        } catch (_) {}

        const perOrderDeliveryFee  = user.subscription?.deliveryFee  ?? globalFees.deliveryFee;
        const perOrderShippingFee  = user.subscription?.shippingFee  ?? globalFees.shippingFee;
        const perOrderPackagingFee = user.subscription?.packagingFee ?? globalFees.packagingFee;
        const perOrderPlatformFee  = user.subscription?.platformFee  ?? globalFees.platformFee;

        const numOrders = upcomingOrders.length;

        // Build dateRange string like "08 Apr - 14 Apr 2026"
        const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        const sDay = String(startOfWeek.getDate()).padStart(2, '0');
        const sMonth = months[startOfWeek.getMonth()];
        const eDay = String(endOfWeek.getDate()).padStart(2, '0');
        const eMonth = months[endOfWeek.getMonth()];
        const eYear = endOfWeek.getFullYear();
        const dateRangeStr = `${sDay} ${sMonth} - ${eDay} ${eMonth} ${eYear}`;

        let weeklySummaryItems = [];
        upcomingOrders.forEach(order => {
            const delDate = new Date(order.deliveryDate || order.orderDate);
            // Ensure YYYY-MM-DD format based on local date components, not UTC string which might shift days
            const yyyy = delDate.getFullYear();
            const mm = String(delDate.getMonth() + 1).padStart(2, '0');
            const dd = String(delDate.getDate()).padStart(2, '0');
            const delDateStr = `${yyyy}-${mm}-${dd}`;
            
            order.items.forEach(item => {
                const vegId = item.vegetable?._id?.toString();
                const inv = vegId ? invMap[vegId] : null;
                const unitLabel = resolveUnitLabel(item.vegetable?.unit, inv?.sellingQuantity, inv?.sellingUnit);
                weeklySummaryItems.push({
                    name: item.vegetable?.name || 'Deleted Item',
                    quantity: item.quantity,
                    unit: unitLabel,
                    price: item.priceAtPurchase,
                    subtotal: item.subtotal,
                    deliveryDate: delDateStr
                });
            });
        });

        const baseItemsAmount = weeklySummaryItems.reduce((sum, item) => sum + item.subtotal, 0);
        const totalSummaryAmount = baseItemsAmount + 
            (perOrderDeliveryFee * numOrders) + 
            (perOrderPlatformFee * numOrders) + 
            (perOrderPackagingFee * numOrders) + 
            (perOrderShippingFee * numOrders);

        const result = {
            nextDelivery, currentInvoice, isWeekendPaymentEnabled,
            weeklySummary: upcomingOrders.length > 0 ? {
                dateRange: dateRangeStr,
                description: `Combined Summary (${numOrders} Deliveries)`,
                deliveryFee: perOrderDeliveryFee * numOrders,
                platformFee: perOrderPlatformFee * numOrders,
                packagingFee: perOrderPackagingFee * numOrders,
                shippingFee: perOrderShippingFee * numOrders,
                totalAmount: totalSummaryAmount,
                items: weeklySummaryItems
            } : null,
            breakdown: breakdown.length > 0 ? breakdown : null
        };

        // Cache billing summary briefly — payment state changes frequently
        setCache(cacheKey, result, TTL.SHORT);

        res.json(result);
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ message: 'Server Error', error: err.message });
    }
};

export const createRazorpayOrder = async (req, res) => {
    try {
        const { amount } = req.body;
        console.log('📦 CREATE-ORDER REQUEST:', { userId: req.user?.id, amount, hasKeyId: !!process.env.RAZORPAY_KEY_ID, hasKeySecret: !!process.env.RAZORPAY_KEY_SECRET, keyIdPrefix: process.env.RAZORPAY_KEY_ID?.substring(0, 12) });
        if (!amount || amount <= 0) return res.status(400).json({ success: false, message: 'Invalid amount' });
        const amountInPaise = Math.round(amount * 100);
        const options = { amount: amountInPaise, currency: 'INR', receipt: `rcpt_${req.user.id.toString().substring(14)}_${Date.now()}`, notes: { userId: req.user.id.toString() } };
        const razorpay = getRazorpay();
        const order = await razorpay.orders.create(options);
        res.status(200).json({ success: true, orderId: order.id, amount: order.amount, currency: order.currency, keyId: process.env.RAZORPAY_KEY_ID });
    } catch (err) {
        console.error('❌ Razorpay create order error:', err.message || err);
        const errorDetail = err.description || (err.error && err.error.description) || err.message || 'Unknown Razorpay Error';
        res.status(500).json({ success: false, message: 'Failed to create payment order', error: errorDetail, code: err.code, razorpay_error: err });
    }
};

export const verifyPayment = async (req, res) => {
    try {
        const { razorpayOrderId, razorpayPaymentId, razorpaySignature, orderIds } = req.body;
        if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
            return res.status(400).json({ success: false, message: 'Missing payment details' });
        }
        const body = `${razorpayOrderId}|${razorpayPaymentId}`;
        const expectedSignature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(body).digest('hex');
        if (expectedSignature !== razorpaySignature) return res.status(400).json({ success: false, message: 'Payment verification failed' });

        let updatedCount = 0;
        if (orderIds && orderIds.length > 0) {
            const result = await Order.updateMany(
                { _id: { $in: orderIds }, customer: req.user.id, paymentStatus: 'pending' },
                { $set: { paymentStatus: 'paid', razorpayOrderId, razorpayPaymentId } }
            );
            updatedCount = result.modifiedCount;
        } else {
            const result = await Order.updateMany(
                { customer: req.user.id, status: { $ne: 'cancelled' }, paymentStatus: 'pending' },
                { $set: { paymentStatus: 'paid', razorpayOrderId, razorpayPaymentId } }
            );
            updatedCount = result.modifiedCount;
        }

        clearCache(`billing:current:${req.user.id}`);
        clearCache(`billing:history:${req.user.id}`);
        clearCache('billing:payment_status');

        res.status(200).json({ success: true, message: `Payment verified. ${updatedCount} order(s) marked as paid.`, paymentId: razorpayPaymentId });
    } catch (err) {
        console.error('Razorpay verify error:', err);
        res.status(500).json({ success: false, message: 'Payment verification error', error: err.message });
    }
};

export const getBillingHistory = async (req, res) => {
    try {
        const cacheKey = `billing:history:${req.user.id}`;
        const cached = getCache(cacheKey);
        if (cached) return res.status(200).json({ success: true, history: cached });

        const paidOrders = await Order.find({ customer: req.user.id, paymentStatus: 'paid' })
            .populate('items.vegetable', 'name price unit imageUrl').sort({ orderDate: -1, deliveryDate: -1 });

        // Build invMap for selling unit labels
        const vegIds = new Set();
        paidOrders.forEach(o => o.items.forEach(i => { if (i.vegetable?._id) vegIds.add(i.vegetable._id.toString()); }));
        const invMap = await buildInvMap(vegIds);

        const history = paidOrders.map(order => ({
            orderId: order._id, date: order.deliveryDate || order.orderDate, amount: order.totalAmount,
            paymentId: order.razorpayPaymentId || 'N/A',
            items: order.items.filter(item => item.vegetable).map(item => {
                const vegId = item.vegetable._id?.toString();
                const inv = vegId ? invMap[vegId] : null;
                return {
                    name: item.vegetable.name,
                    quantity: item.quantity,
                    unit: resolveUnitLabel(item.vegetable.unit, inv?.sellingQuantity, inv?.sellingUnit),
                    price: item.priceAtPurchase,
                    imageUrl: item.vegetable.imageUrl,
                };
            })
        }));

        setCache(cacheKey, history, TTL.MEDIUM);
        res.status(200).json({ success: true, history });
    } catch (err) {
        console.error('Billing history error:', err);
        res.status(500).json({ success: false, message: 'Failed to fetch billing history', error: err.message });
    }
};

export const getAdminBillingHistory = async (req, res) => {
    try {
        const cacheKey = `billing:history:admin:${req.params.userId}`;
        const cached = getCache(cacheKey);
        if (cached) return res.status(200).json({ success: true, history: cached });

        const paidOrders = await Order.find({ customer: req.params.userId, paymentStatus: 'paid' })
            .populate('items.vegetable', 'name price unit imageUrl').sort({ orderDate: -1, deliveryDate: -1 });

        // Build invMap for selling unit labels
        const vegIds = new Set();
        paidOrders.forEach(o => o.items.forEach(i => { if (i.vegetable?._id) vegIds.add(i.vegetable._id.toString()); }));
        const invMap = await buildInvMap(vegIds);

        const history = paidOrders.map(order => ({
            orderId: order._id, date: order.deliveryDate || order.orderDate, amount: order.totalAmount,
            paymentId: order.razorpayPaymentId || 'N/A',
            items: order.items.filter(item => item.vegetable).map(item => {
                const vegId = item.vegetable._id?.toString();
                const inv = vegId ? invMap[vegId] : null;
                return {
                    name: item.vegetable.name,
                    quantity: item.quantity,
                    unit: resolveUnitLabel(item.vegetable.unit, inv?.sellingQuantity, inv?.sellingUnit),
                    price: item.priceAtPurchase,
                    imageUrl: item.vegetable.imageUrl,
                };
            })
        }));

        setCache(cacheKey, history, TTL.MEDIUM);
        res.status(200).json({ success: true, history });
    } catch (err) {
        console.error('Admin billing history error:', err);
        res.status(500).json({ success: false, message: 'Failed to fetch billing history', error: err.message });
    }
};

export const getPaymentStatus = async (req, res) => {
    try {
        const cacheKey = 'billing:payment_status';
        const cached = getCache(cacheKey);
        if (cached) return res.status(200).json({ success: true, users: cached });

        const today = new Date();
        const currentDay = today.getDay();
        const startOfWeek = new Date(today);
        startOfWeek.setDate(today.getDate() - (currentDay === 0 ? 6 : currentDay - 1));
        startOfWeek.setHours(0, 0, 0, 0);
        const endOfWeek = new Date(startOfWeek);
        endOfWeek.setDate(startOfWeek.getDate() + 6);
        endOfWeek.setHours(23, 59, 59, 999);

        const customers = await User.find({ role: 'customer' }).select('name email phone customerNumber').lean();
        // Include orders that have been confirmed/delivered — exclude only
        // 'pending' (auto-created, unconfirmed) and 'cancelled'
        const weekOrders = await Order.find({
            status: { $in: ['confirmed', 'preparing', 'out_for_delivery', 'delivered'] },
            $or: [{ deliveryDate: { $gte: startOfWeek, $lte: endOfWeek } }, { orderDate: { $gte: startOfWeek, $lte: endOfWeek } }]
        }).lean();

        const ordersByCustomer = {};
        weekOrders.forEach(order => {
            const cid = order.customer.toString();
            if (!ordersByCustomer[cid]) ordersByCustomer[cid] = [];
            ordersByCustomer[cid].push(order);
        });

        const users = customers
            .map(c => {
                const orders = ordersByCustomer[c._id.toString()] || [];
                // Skip users with no delivered orders this week
                if (orders.length === 0) return null;
                let paidAmount = 0, pendingAmount = 0, weeklyTotal = 0;
                orders.forEach(o => {
                    weeklyTotal += o.totalAmount;
                    if (o.paymentStatus === 'paid') {
                        paidAmount += o.totalAmount;
                    } else if (o.paymentStatus === 'pending') {
                        pendingAmount += o.totalAmount;
                    }
                });
                const status = pendingAmount > 0 ? 'unpaid' : 'paid';
                return { userId: c._id, name: c.name, email: c.email, phone: c.phone || '', customerNumber: c.customerNumber, status, totalOrders: orders.length, paidAmount, pendingAmount, weeklyTotal };
            })
            .filter(Boolean);


        const priority = { unpaid: 0, paid: 1 };
        users.sort((a, b) => (priority[a.status] ?? 2) - (priority[b.status] ?? 2));

        setCache(cacheKey, users, TTL.SHORT);
        res.status(200).json({ success: true, users });
    } catch (err) {
        console.error('Payment status error:', err);
        res.status(500).json({ success: false, message: 'Failed to fetch payment status', error: err.message });
    }
};

export const markPaidOffline = async (req, res) => {
    try {
        const { userId } = req.body;
        if (!userId) return res.status(400).json({ success: false, message: 'userId is required' });

        const today = new Date();
        const currentDay = today.getDay();
        const startOfWeek = new Date(today);
        startOfWeek.setDate(today.getDate() - (currentDay === 0 ? 6 : currentDay - 1));
        startOfWeek.setHours(0, 0, 0, 0);
        const endOfWeek = new Date(startOfWeek);
        endOfWeek.setDate(startOfWeek.getDate() + 6);
        endOfWeek.setHours(23, 59, 59, 999);

        const result = await Order.updateMany(
            {
                customer: userId,
                paymentStatus: 'pending',
                status: { $ne: 'cancelled' },
                $or: [
                    { deliveryDate: { $gte: startOfWeek, $lte: endOfWeek } },
                    { orderDate:   { $gte: startOfWeek, $lte: endOfWeek } },
                ],
            },
            { $set: { paymentStatus: 'paid', status: 'delivered' } }
        );

        deleteCache('billing:payment_status');
        res.status(200).json({
            success: true,
            message: `Marked ${result.modifiedCount} order(s) as paid offline`,
            modifiedCount: result.modifiedCount,
        });
    } catch (err) {
        console.error('markPaidOffline error:', err);
        res.status(500).json({ success: false, message: 'Failed to mark as paid', error: err.message });
    }
};