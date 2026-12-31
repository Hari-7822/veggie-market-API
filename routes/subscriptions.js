import express from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { requireActiveMembership } from '../middleware/checkMembership.js';
import { getCurrentSubscription,
     createSubscription,
     pauseSubscription,
     resumeSubscription, 
     skipNextDelivery, 
     updateBasket, 
     updateDeliveryFee, 
     updateAdditionalFees, 
     updatePreferences,
     updatePaymentMethod,
     getDeliveryDates, 
     getAllSubscriptions, 
     updateDeliveryDate, 
     markDelivered, 
     cancelSubscription, 
     adminCancelSubscription,
     updateUserDeliveryDates } from '../controllers/subscriptionController.js';

const router = express.Router();

router.get('/current', protect, getCurrentSubscription);
router.post('/create', protect, createSubscription);
router.put('/pause', protect, pauseSubscription);
router.put('/resume', protect, resumeSubscription);
router.post('/skip-next', protect, requireActiveMembership, skipNextDelivery);
router.put('/basket', protect, requireActiveMembership, updateBasket);
router.put('/preferences', protect, requireActiveMembership, updatePreferences);
router.patch('/payment-method', protect, requireActiveMembership, updatePaymentMethod);
router.delete('/cancel', protect, cancelSubscription);
router.get('/delivery-dates', protect, getDeliveryDates);
router.put('/admin/delivery-fee', protect, authorize('admin'), updateDeliveryFee);
router.put('/admin/additional-fees', protect, authorize('admin'), updateAdditionalFees);
router.get('/admin/all', protect, authorize('admin'), getAllSubscriptions);
router.put('/admin/update-date', protect, authorize('admin'), updateDeliveryDate);
router.post('/admin/mark-delivered', protect, authorize('admin'), markDelivered);
router.delete('/admin/:userId/cancel', protect, authorize('admin'), adminCancelSubscription);
router.put('/admin/user-delivery-dates', protect, authorize('admin'), updateUserDeliveryDates);

export default router;