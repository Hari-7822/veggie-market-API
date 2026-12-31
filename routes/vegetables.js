import express from 'express';

import {
  getVegetables,
  getVegetableById,
  createVegetable,
  updateVegetable,
  deleteVegetable,
  addReview,
  getReviews,
  updateReview,
  deleteReview,
} from '../controllers/vegetableController.js';

import { protect, authorize } from '../middleware/auth.js';
import upload from '../middleware/upload.js';

const router = express.Router();

router.get('/', getVegetables);
router.get('/:id', getVegetableById);

router.post('/', protect, authorize('admin'), upload.single('image'), createVegetable);
router.put('/:id', protect, authorize('admin'), upload.single('image'), updateVegetable);
router.delete('/:id', protect, authorize('admin'), deleteVegetable);

// Review sub-routes
router.get('/:id/reviews', getReviews);                          // public
router.post('/:id/reviews', protect, addReview);                 // logged-in
router.put('/:id/reviews/:reviewId', protect, updateReview);     // owner only
router.delete('/:id/reviews/:reviewId', protect, deleteReview);  // owner or admin

export default router;