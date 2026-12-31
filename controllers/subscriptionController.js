import User from '../models/User.js';
import SystemSetting from '../models/SystemSetting.js';
import Inventory from '../models/Inventory.js';
import Order from '../models/Order.js';
import { getCache, setCache, clearCache, deleteCache, TTL } from '../utils/cache.js';
import {createOrder} from './orderController.js';
import { notifyPaymentDue } from '../services/notificationService.js';
import { sendWelcomeMessage } from '../services/whatsappService.js';

export const getGlobalDeliveryDates = async () => {
    const cacheKey = 'settings:weeklyDeliveryDates:parsed';
    const cached = getCache(cacheKey);
    if (cached) return cached;

    const setting = await SystemSetting.findOne({ key: 'weeklyDeliveryDates' });
    if (!setting || !setting.value || !Array.isArray(setting.value)) return [];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const dates = setting.value.map(dateStr => new Date(dateStr)).filter(date => date >= today).sort((a, b) => a - b);
    setCache(cacheKey, dates, TTL.MEDIUM);
    return dates;
};

function invalidateSubscriptionCaches(userId) {
    deleteCache(`user:${userId}`);
    deleteCache(`subscription:${userId}`);
    clearCache(`billing:current:${userId}`);
    clearCache('billing:payment_status');
    clearCache('subscriptions:all');
    clearCache('orders:upcoming');
    clearCache('orders:daily');
}

export const cancelSubscription = async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });
        if (!user.subscription || !user.subscription.isActive) {
            return res.status(400).json({ success: false, message: 'No active subscription to cancel' });
        }
        user.subscription.isActive = false;
        user.subscription.cancelledAt = new Date();
        user.subscription.nextDeliveryDate = null;
        user.subscription.pauseUntil = null;
        user.subscription.appliedCoupon = undefined;
        if (user.appSubscription) {
             user.appSubscription.status = 'cancelled';
        } else {
             user.appSubscription = { status: 'cancelled' };
        }
        await Order.updateMany(
            {
                customer: req.user.id,
                status: { $in: ['pending', 'confirmed', 'preparing'] }
            },
            {
                status: 'cancelled',
                cancellationReason: 'Subscription cancelled'
            }
        );
        await user.save();
        invalidateSubscriptionCaches(req.user.id);
        res.status(200).json({ success: true, message: 'Subscription cancelled successfully', subscription: user.subscription });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error cancelling subscription', error: error.message });
    }
};

export const adminCancelSubscription = async (req, res) => {
    try {
        const user = await User.findById(req.params.userId);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });
        if (!user.subscription || !user.subscription.isActive) {
            return res.status(400).json({ success: false, message: 'User has no active subscription' });
        }
        user.subscription.isActive = false;
        user.subscription.cancelledAt = new Date();
        user.subscription.nextDeliveryDate = null;
        user.subscription.pauseUntil = null;
        user.subscription.appliedCoupon = undefined;
        if (user.appSubscription) {
             user.appSubscription.status = 'cancelled';
        } else {
             user.appSubscription = { status: 'cancelled' };
        }
        await Order.updateMany(
            {
                customer: req.params.userId,
                status: { $in: ['pending', 'confirmed', 'preparing'] }
            },
            {
                status: 'cancelled',
                cancellationReason: 'Subscription cancelled by admin'
            }
        );
        await user.save();
        invalidateSubscriptionCaches(req.params.userId);
        res.status(200).json({ success: true, message: `Subscription cancelled for ${user.name}`, subscription: user.subscription });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error cancelling subscription', error: error.message });
    }
};

export const getCurrentSubscription = async (req, res) => {
    try {
        const cacheKey = `subscription:${req.user.id}`;
        const cached = getCache(cacheKey);
        if (cached) return res.status(200).json(cached);

        const user = await User.findById(req.user.id).populate('subscription.recurringBasket.vegetable');
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        const appEndDate = user.appSubscription?.endDate;
        if (appEndDate && new Date(appEndDate) < new Date() && user.subscription?.isActive) {
            user.subscription.isActive = false;
            user.subscription.cancelledAt = new Date();
            user.subscription.nextDeliveryDate = null;
            if (user.appSubscription) user.appSubscription.status = 'cancelled';
            await Order.updateMany(
                {
                    customer: req.user.id,
                    status: { $in: ['pending', 'confirmed', 'preparing'] }
                },
                {
                    status: 'cancelled',
                    cancellationReason: 'Membership expired'
                }
            );
            await user.save();
            invalidateSubscriptionCaches(req.user.id);
        }

        let invMap = {};
        if (user.subscription.recurringBasket && user.subscription.recurringBasket.length > 0) {
            const vegIds = user.subscription.recurringBasket
                .filter(item => item.vegetable && item.vegetable._id)
                .map(item => item.vegetable._id);
            if (vegIds.length > 0) {
                const inventories = await Inventory.find({ vegetable: { $in: vegIds } });
                inventories.forEach(inv => {
                    invMap[inv.vegetable.toString()] = {
                        price: inv.price || 0,
                        sellingQuantity: inv.sellingQuantity ?? null,
                        sellingUnit: inv.sellingUnit ?? null,
                    };
                });
            }
        }

        const plainBasket = (user.subscription.recurringBasket || []).map(item => {
            const vegRaw = item.vegetable;
            const vegPlain = vegRaw
                ? (vegRaw.toObject ? vegRaw.toObject() : { ...vegRaw })
                : null;
            if (vegPlain && vegRaw._id) {
                const inv = invMap[vegRaw._id.toString()] || {};
                vegPlain.price = inv.price || 0;
                vegPlain.sellingQuantity = inv.sellingQuantity ?? null;
                vegPlain.sellingUnit = inv.sellingUnit ?? null;
            }
            return {
                vegetable: vegPlain,
                quantity: item.quantity,
                frequency: item.frequency,
            };
        });

        let basketTotal = 0;
        plainBasket.forEach(item => {
            const price = item.vegetable?.price || 0;
            basketTotal += price * (item.quantity || 1);
        });

        let globalFees = { deliveryFee: 0, shippingFee: 0, packagingFee: 0, platformFee: 0 };
        try {
            const feesCacheKey = 'settings:additionalFees';
            let feesVal = getCache(feesCacheKey);
            if (!feesVal) {
                const feeSetting = await SystemSetting.findOne({ key: 'additionalFees' });
                if (feeSetting && feeSetting.value) { feesVal = feeSetting.value; setCache(feesCacheKey, feesVal, TTL.LONG); }
            }
            if (feesVal) globalFees = { ...globalFees, ...feesVal };
        } catch (_) {}

        const deliveryFee  = user.subscription.deliveryFee  ?? globalFees.deliveryFee;
        const shippingFee  = user.subscription.shippingFee  ?? globalFees.shippingFee;
        const packagingFee = user.subscription.packagingFee ?? globalFees.packagingFee;
        const platformFee  = user.subscription.platformFee  ?? globalFees.platformFee;

        const globalDates = await getGlobalDeliveryDates();
        const today = new Date(); today.setHours(0, 0, 0, 0);
        let baseDates = globalDates;
        if (user.subscription.customDeliveryDates && user.subscription.customDeliveryDates.length > 0) {
            baseDates = user.subscription.customDeliveryDates
                .map(d => new Date(d))
                .filter(d => d >= today)
                .sort((a, b) => a - b);
        }
        const upcomingDates = user.subscription.isActive
            ? baseDates.filter(d => !user.subscription.pauseUntil || new Date(user.subscription.pauseUntil) < d)
            : [];

        if (user.subscription.isActive) {
            let autoAdvance = false;
            let pushTarget = null;

            if (user.subscription.nextDeliveryDate) {
                const nextDel = new Date(user.subscription.nextDeliveryDate);
                nextDel.setHours(0, 0, 0, 0);

                if (nextDel.getTime() < today.getTime()) {
                    autoAdvance = true;
                    pushTarget = baseDates.find(d => d >= today);
                } else if (nextDel.getTime() === today.getTime() && plainBasket.length === 0) {
                    autoAdvance = true;
                    pushTarget = baseDates.find(d => d > today);
                }
            } else if (!user.subscription.pauseUntil && upcomingDates.length > 0) {
                autoAdvance = true;
                pushTarget = upcomingDates[0];
            }

            if (autoAdvance && pushTarget) {
                user.subscription.nextDeliveryDate = pushTarget;
                await user.save();
            }
        }

        let discountAmount = 0;
        let grandTotal = basketTotal;
        const appliedCoupon = user.subscription.appliedCoupon;
        if (appliedCoupon && appliedCoupon.code) {
            if (appliedCoupon.discountType === 'flat') discountAmount = Math.min(appliedCoupon.discountValue, basketTotal);
            else if (appliedCoupon.discountType === 'percent') discountAmount = Math.round((basketTotal * appliedCoupon.discountValue) / 100 * 100) / 100;
        }
        grandTotal = Math.max(0, basketTotal - discountAmount) + deliveryFee + shippingFee + packagingFee + platformFee;

        const subObj = user.subscription.toObject ? user.subscription.toObject() : { ...user.subscription };
        subObj.recurringBasket = plainBasket;

        const result = { success: true, subscription: subObj, basketTotal, deliveryFee, shippingFee, packagingFee, platformFee, appliedCoupon, discountAmount, grandTotal, upcomingDeliveryDates: upcomingDates };
        setCache(cacheKey, result, TTL.SHORT);
        res.status(200).json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error fetching subscription', error: error.message });
    }
};

export const createSubscription = async (req, res) => {
    try {
        const { plan, paymentMethod, deliveryAddressId, initialBasket, deliveryFee } = req.body;
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });
        
        const appEndDate = user.appSubscription?.endDate;
        if (appEndDate && new Date(appEndDate) < new Date()) {
            return res.status(403).json({ success: false, message: 'Cannot create subscription: App membership has expired' });
        }
        
        const globalDates = await getGlobalDeliveryDates();
        
        const skipDate = new Date();
        skipDate.setHours(0, 0, 0, 0);
        skipDate.setDate(skipDate.getDate() + 2);
        
        const validDates = globalDates.filter(d => d >= skipDate);
        const nextDelivery = validDates.length > 0 ? validDates[0] : null;

        const isFirstSubscription = !user.subscription || !user.subscription.startDate;
        user.subscription = { isActive: true, plan: plan || 'weekly', deliveryDays: [], paymentMethod: paymentMethod || 'COD', deliveryAddressId: deliveryAddressId || null, deliveryFee: typeof deliveryFee === 'number' ? deliveryFee : 0, pauseUntil: null, recurringBasket: initialBasket || [], startDate: new Date(), nextDeliveryDate: nextDelivery };
        await user.save();
        invalidateSubscriptionCaches(req.user.id);
        res.status(201).json({ success: true, message: 'Subscription created successfully', subscription: user.subscription });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error creating subscription', error: error.message });
    }
};

export const pauseSubscription = async (req, res) => {
    try {
        const { pauseUntil } = req.body;
        if (!pauseUntil) return res.status(400).json({ success: false, message: 'Please provide pause end date' });
        const pauseDate = new Date(pauseUntil);
        if (pauseDate <= new Date()) return res.status(400).json({ success: false, message: 'Pause date must be in the future' });
        const user = await User.findById(req.user.id);
        if (!user || !user.subscription.isActive) return res.status(404).json({ success: false, message: 'No active subscription found' });
        user.subscription.pauseUntil = pauseDate;
        const globalDates = await getGlobalDeliveryDates();
        user.subscription.nextDeliveryDate = globalDates.find(d => d > pauseDate) || null;
        await user.save();
        invalidateSubscriptionCaches(req.user.id);
        res.status(200).json({ success: true, message: 'Subscription paused successfully', subscription: user.subscription });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error pausing subscription', error: error.message });
    }
};

export const resumeSubscription = async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user || !user.subscription.isActive) return res.status(404).json({ success: false, message: 'No active subscription found' });
        
        const appEndDate = user.appSubscription?.endDate;
        if (appEndDate && new Date(appEndDate) < new Date()) {
            return res.status(403).json({ success: false, message: 'Cannot resume: App membership has expired' });
        }
        
        user.subscription.pauseUntil = null;
        const globalDates = await getGlobalDeliveryDates();
        const today = new Date(); today.setHours(0, 0, 0, 0);
        user.subscription.nextDeliveryDate = globalDates.find(d => d >= today) || null;
        await user.save();
        invalidateSubscriptionCaches(req.user.id);
        res.status(200).json({ success: true, message: 'Subscription resumed successfully', subscription: user.subscription });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error resuming subscription', error: error.message });
    }
};

export const skipNextDelivery = async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user || !user.subscription.isActive) return res.status(404).json({ success: false, message: 'No active subscription found' });
        
        const appEndDate = user.appSubscription?.endDate;
        if (appEndDate && new Date(appEndDate) < new Date()) {
            return res.status(403).json({ success: false, message: 'Cannot skip delivery: App membership has expired' });
        }
        
        const currentNextDelivery = user.subscription.nextDeliveryDate ? new Date(user.subscription.nextDeliveryDate) : new Date();
        const globalDates = await getGlobalDeliveryDates();
        user.subscription.nextDeliveryDate = globalDates.find(d => d > currentNextDelivery) || null;
        await user.save();
        invalidateSubscriptionCaches(req.user.id);
        res.status(200).json({ success: true, message: 'Next delivery skipped successfully', subscription: user.subscription });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error skipping delivery', error: error.message });
    }
};

export const updateBasket = async (req, res) => {
    try {
        const { items } = req.body;
        if (!items || !Array.isArray(items)) return res.status(400).json({ success: false, message: 'Please provide basket items' });
        const user = await User.findById(req.user.id);
        if (!user || !user.subscription.isActive) return res.status(404).json({ success: false, message: 'No active subscription found' });
        
        const appEndDate = user.appSubscription?.endDate;
        if (appEndDate && new Date(appEndDate) < new Date()) {
            return res.status(403).json({ success: false, message: 'Cannot update basket: App membership has expired' });
        }

        if (user.subscription.nextDeliveryDate) {
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            const nextDel = new Date(user.subscription.nextDeliveryDate);
            nextDel.setHours(0, 0, 0, 0);
            const hasExistingItems = user.subscription.recurringBasket && user.subscription.recurringBasket.length > 0;
            if (today.getTime() === nextDel.getTime() && hasExistingItems) {
                return res.status(400).json({ success: false, message: 'Cannot modify basket on the day of delivery' });
            }
        }

        user.subscription.recurringBasket = items;
        await user.save();
        invalidateSubscriptionCaches(req.user.id);
        const updatedUser = await User.findById(req.user.id).populate('subscription.recurringBasket.vegetable');
        res.status(200).json({ success: true, message: 'Basket updated successfully', subscription: updatedUser.subscription });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error updating basket', error: error.message });
    }
};

export const updateDeliveryFee = async (req, res) => {
    try {
        const { userId, deliveryFee } = req.body;
        if (!userId || typeof deliveryFee !== 'number') return res.status(400).json({ success: false, message: 'userId and numeric deliveryFee required' });
        const user = await User.findById(userId);
        if (!user || !user.subscription || !user.subscription.isActive) return res.status(404).json({ success: false, message: 'Active subscription not found' });
        user.subscription.deliveryFee = deliveryFee;
        await user.save();
        invalidateSubscriptionCaches(userId);
        res.json({ success: true, message: 'Delivery fee updated', subscription: user.subscription });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error updating delivery fee', error: error.message });
    }
};

export const updateAdditionalFees = async (req, res) => {
    try {
        const { userId, deliveryFee, shippingFee, packagingFee, platformFee } = req.body;
        if (!userId) return res.status(400).json({ success: false, message: 'userId is required' });
        const user = await User.findById(userId);
        if (!user || !user.subscription || !user.subscription.isActive) return res.status(404).json({ success: false, message: 'Active subscription not found for this user' });
        if (deliveryFee  !== undefined) user.subscription.deliveryFee  = deliveryFee;
        if (shippingFee  !== undefined) user.subscription.shippingFee  = shippingFee;
        if (packagingFee !== undefined) user.subscription.packagingFee = packagingFee;
        if (platformFee  !== undefined) user.subscription.platformFee  = platformFee;
        await user.save();
        invalidateSubscriptionCaches(userId);
        res.json({ success: true, message: 'Per-individual fee overrides updated', fees: { deliveryFee: user.subscription.deliveryFee, shippingFee: user.subscription.shippingFee, packagingFee: user.subscription.packagingFee, platformFee: user.subscription.platformFee } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error updating fees', error: error.message });
    }
};

export const updatePreferences = async (req, res) => {
    try {
        const { paymentMethod, deliveryAddressId } = req.body;
        const user = await User.findById(req.user.id);
        if (!user || !user.subscription || !user.subscription.isActive) return res.status(404).json({ success: false, message: 'No active subscription found' });
        
        const appEndDate = user.appSubscription?.endDate;
        if (appEndDate && new Date(appEndDate) < new Date()) {
            return res.status(403).json({ success: false, message: 'Cannot update preferences: App membership has expired' });
        }
        
        if (paymentMethod) user.subscription.paymentMethod = paymentMethod === 'online' ? 'UPI' : 'COD';
        if (deliveryAddressId) user.subscription.deliveryAddressId = deliveryAddressId;
        await user.save();
        invalidateSubscriptionCaches(req.user.id);
        res.status(200).json({ success: true, message: 'Subscription preferences updated', subscription: user.subscription });
        createOrder(user._id.toString(), true).catch(err => console.error('Error creating order after preference update:', err.message));
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error updating subscription preferences', error: error.message });
    }
};

export const updatePaymentMethod = async (req, res) => {
    try {
        const { paymentMethod } = req.body;
        if (!paymentMethod) return res.status(400).json({ success: false, message: 'paymentMethod is required' });

        const user = await User.findById(req.user.id);
        if (!user || !user.subscription || !user.subscription.isActive) {
            return res.status(404).json({ success: false, message: 'No active subscription found' });
        }
        
        const appEndDate = user.appSubscription?.endDate;
        if (appEndDate && new Date(appEndDate) < new Date()) {
            return res.status(403).json({ success: false, message: 'Cannot update payment method: App membership has expired' });
        }

        user.subscription.paymentMethod = paymentMethod === 'online' ? 'UPI' : 'COD';
        await user.save();
        invalidateSubscriptionCaches(req.user.id);

        res.status(200).json({
            success: true,
            message: 'Payment method updated',
            paymentMethod: user.subscription.paymentMethod,
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error updating payment method', error: error.message });
    }
};

export const getDeliveryDates = async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user || !user.subscription.isActive) return res.status(404).json({ success: false, message: 'No active subscription found' });

        const globalDates = await getGlobalDeliveryDates();
        
        const today = new Date(); today.setHours(0, 0, 0, 0);
        let baseDates = globalDates;
        
        if (user.subscription.customDeliveryDates && user.subscription.customDeliveryDates.length > 0) {
            baseDates = user.subscription.customDeliveryDates
                .map(d => new Date(d))
                .filter(d => d >= today)
                .sort((a, b) => a - b);
        }

        const dates = baseDates.filter(d => !user.subscription.pauseUntil || new Date(user.subscription.pauseUntil) < d);
        
        res.status(200).json({ success: true, deliveryDates: dates });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error fetching delivery dates', error: error.message });
    }
};

export const getAllSubscriptions = async (req, res) => {
    try {
        const cacheKey = 'subscriptions:all';
        const cached = getCache(cacheKey);
        if (cached) return res.status(200).json(cached);

        const now = new Date();
        const users = await User.find({ 'subscription.isActive': true })
            .select('name email phone subscription appSubscription isPayNowEnabled')
            .populate('subscription.recurringBasket.vegetable', 'name unit price');

        const expiredUserIds = [];
        for (const user of users) {
            const endDate = user.appSubscription?.endDate;
            if (endDate && new Date(endDate) < now) {
                user.subscription.isActive = false;
                user.subscription.cancelledAt = now;
                user.subscription.nextDeliveryDate = null;
                if (user.appSubscription) {
                    user.appSubscription.status = 'cancelled';
                }
                await Order.updateMany(
                    {
                        customer: user._id,
                        status: { $in: ['pending', 'confirmed', 'preparing'] }
                    },
                    {
                        status: 'cancelled',
                        cancellationReason: 'Membership expired'
                    }
                );
                await user.save();
                expiredUserIds.push(user._id.toString());
                invalidateSubscriptionCaches(user._id.toString());
            }
        }

        const activeUsers = expiredUserIds.length > 0
            ? await User.find({ 'subscription.isActive': true })
                .select('name email phone subscription appSubscription isPayNowEnabled')
                .populate('subscription.recurringBasket.vegetable', 'name unit price')
            : users.filter(u => u.subscription.isActive);

        const result = { success: true, count: activeUsers.length, users: activeUsers };
        setCache(cacheKey, result, TTL.SHORT);
        res.status(200).json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error fetching subscriptions', error: error.message });
    }
};

export const updateDeliveryDate = async (req, res) => {
    try {
        const { userId, nextDeliveryDate } = req.body;
        if (!userId || !nextDeliveryDate) return res.status(400).json({ success: false, message: 'Please provide userId and nextDeliveryDate' });
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });
        if (!user.subscription.isActive) return res.status(400).json({ success: false, message: 'User does not have an active subscription' });
        
        const appEndDate = user.appSubscription?.endDate;
        if (appEndDate && new Date(appEndDate) < new Date()) {
            return res.status(403).json({ success: false, message: 'Cannot update delivery date: App membership has expired' });
        }
        
        if (!user.subscription) user.subscription = {};
        user.subscription.isActive = true;

        const dateStr = nextDeliveryDate.split('T')[0];
        const newDate = new Date(`${dateStr}T00:00:00.000Z`);

        user.subscription.nextDeliveryDate = newDate;
        await user.save();

        try {
            const orderResult = await Order.updateMany(
                {
                    customer: userId,
                    status: { $in: ['pending', 'confirmed', 'preparing'] },
                },
                { $set: { deliveryDate: newDate } }
            );
            console.log(`[updateDeliveryDate] Synced deliveryDate to ${newDate.toISOString()} for ${orderResult.modifiedCount} order(s) of user ${userId}`);
        } catch (orderErr) {
            console.error('[updateDeliveryDate] Failed to sync order deliveryDate:', orderErr.message);
        }

        invalidateSubscriptionCaches(userId);
        res.status(200).json({ success: true, message: 'Delivery date updated successfully', subscription: user.subscription });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error updating delivery date', error: error.message });
    }
};

export const markDelivered = async (req, res) => {
    try {
        const { userId, paymentCollected = true } = req.body;
        if (!userId) return res.status(400).json({ success: false, message: 'userId is required' });
        const user = await User.findById(userId).populate('subscription.recurringBasket.vegetable', 'name unit price');
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });
        if (!user.subscription || !user.subscription.isActive) return res.status(400).json({ success: false, message: 'User has no active subscription' });
        
        const appEndDate = user.appSubscription?.endDate;
        if (appEndDate && new Date(appEndDate) < new Date()) {
            return res.status(403).json({ success: false, message: 'Cannot mark delivered: App membership has expired' });
        }
        
        const basket = user.subscription.recurringBasket;

        // ── Fallback: if subscription basket is empty, look for an existing Order ──
        // The customer may have confirmed their delivery via the app, which creates
        // an Order record. Analytics & daily-needs show these orders, so mark-delivered
        // should be able to process them too.
        if (!basket || basket.length === 0) {
            const existingOrder = await Order.findOne({
                customer: userId,
                status: { $in: ['pending', 'confirmed', 'preparing'] },
            }).populate('items.vegetable', 'name unit price').sort({ orderDate: -1 });

            if (!existingOrder || !existingOrder.items || existingOrder.items.length === 0) {
                return res.status(400).json({ success: false, message: 'Subscription basket is empty and no pending order found' });
            }

            // Mark the existing order as delivered
            existingOrder.status = 'delivered';
            existingOrder.paymentStatus = paymentCollected ? 'paid' : 'pending';
            existingOrder.deliveryDate = new Date();
            await existingOrder.save();

            // Advance the next delivery date
            const globalDates = await getGlobalDeliveryDates();
            const currentNext = user.subscription.nextDeliveryDate ? new Date(user.subscription.nextDeliveryDate) : new Date();
            user.subscription.nextDeliveryDate = globalDates.find(d => d > currentNext) || null;
            if (user.subscription.pauseUntil && user.subscription.nextDeliveryDate && new Date(user.subscription.pauseUntil) > user.subscription.nextDeliveryDate) {
                user.subscription.nextDeliveryDate = globalDates.find(d => d > new Date(user.subscription.pauseUntil)) || null;
            }
            await user.save();
            invalidateSubscriptionCaches(userId);

            const totalAmount = existingOrder.totalAmount || existingOrder.items.reduce((sum, i) => sum + (i.subtotal || 0), 0);
            res.status(201).json({ success: true, message: `Delivery recorded for ${user.name}. Existing order marked delivered, next delivery updated.`, orderId: existingOrder._id, totalAmount, nextDeliveryDate: user.subscription.nextDeliveryDate });

            if (!paymentCollected) {
                notifyPaymentDue(userId, totalAmount)
                    .catch(err => console.error('[FCM] Payment notification failed:', err.message));
            }
            return;
        }

        const vegIds = basket.filter(b => b.vegetable && b.vegetable._id).map(b => b.vegetable._id);
        const inventories = await Inventory.find({ vegetable: { $in: vegIds } });
        const priceMap = {};
        inventories.forEach(inv => { priceMap[inv.vegetable.toString()] = inv.price || 0; });

        const orderItems = basket.filter(b => b.vegetable).map(b => {
            const price = priceMap[b.vegetable._id.toString()] || 0;
            return { vegetable: b.vegetable._id, quantity: b.quantity, priceAtPurchase: price, subtotal: price * b.quantity };
        });
        if (orderItems.length === 0) return res.status(400).json({ success: false, message: 'No valid items in basket' });

        const totalAmount = orderItems.reduce((sum, i) => sum + i.subtotal, 0);
        let deliveryAddr = null;
        if (user.subscription && user.subscription.deliveryAddressId && user.addresses) {
            deliveryAddr = user.addresses.find(a => a._id.toString() === user.subscription.deliveryAddressId.toString());
        }
        if (!deliveryAddr && user.addresses) deliveryAddr = user.addresses.find(a => a.isDefault);

        const order = await Order.create({
            customer: user._id, items: orderItems, totalAmount,
            deliveryAddress: deliveryAddr ? { flatNo: deliveryAddr.flatNo, apartmentName: deliveryAddr.apartmentName, street: deliveryAddr.street, city: deliveryAddr.city, state: deliveryAddr.state, zipCode: deliveryAddr.zipCode } : {},
            status: 'delivered', paymentStatus: paymentCollected ? 'paid' : 'pending',
            deliveryDate: new Date(), notes: 'Subscription delivery',
        });

        const globalDates = await getGlobalDeliveryDates();
        const currentNext = user.subscription.nextDeliveryDate ? new Date(user.subscription.nextDeliveryDate) : new Date();
        user.subscription.nextDeliveryDate = globalDates.find(d => d > currentNext) || null;
        if (user.subscription.pauseUntil && user.subscription.nextDeliveryDate && new Date(user.subscription.pauseUntil) > user.subscription.nextDeliveryDate) {
            user.subscription.nextDeliveryDate = globalDates.find(d => d > new Date(user.subscription.pauseUntil)) || null;
        }
        await user.save();
        invalidateSubscriptionCaches(userId);

        res.status(201).json({ success: true, message: `Delivery recorded for ${user.name}. Order created, next delivery updated.`, orderId: order._id, totalAmount, nextDeliveryDate: user.subscription.nextDeliveryDate });

        if (!paymentCollected) {
            notifyPaymentDue(userId, totalAmount)
                .catch(err => console.error('[FCM] Payment notification failed:', err.message));
        }
    } catch (error) {
        console.error('mark-delivered error:', error);
        res.status(500).json({ success: false, message: 'Error recording delivery', error: error.message });
    }
};

export const updateUserDeliveryDates = async (req, res) => {
    try {
        const { userId, dates } = req.body;
        if (!userId || !Array.isArray(dates)) {
            return res.status(400).json({ success: false, message: 'userId and dates array are required' });
        }
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });
        if (!user.subscription || !user.subscription.isActive) {
            return res.status(400).json({ success: false, message: 'User has no active subscription' });
        }
        
        const appEndDate = user.appSubscription?.endDate;
        if (appEndDate && new Date(appEndDate) < new Date()) {
            return res.status(403).json({ success: false, message: 'Cannot update delivery dates: App membership has expired' });
        }

        const parsedDates = dates.map(d => new Date(d)).filter(d => !isNaN(d.getTime())).sort((a, b) => a - b);

        user.subscription.customDeliveryDates = parsedDates;

        const today = new Date(); today.setHours(0, 0, 0, 0);
        const futureDates = parsedDates.filter(d => d >= today);
        if (futureDates.length > 0) {
            user.subscription.nextDeliveryDate = futureDates[0];
        }

        await user.save();
        invalidateSubscriptionCaches(userId);

        res.status(200).json({
            success: true,
            message: `Set ${parsedDates.length} delivery dates for ${user.name}`,
            customDeliveryDates: user.subscription.customDeliveryDates,
            nextDeliveryDate: user.subscription.nextDeliveryDate
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error updating delivery dates', error: error.message });
    }
};