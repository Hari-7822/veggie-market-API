import mongoose from 'mongoose';
import Vegetable from '../models/Vegetable.js';
import Inventory from '../models/Inventory.js';
import { sendNotificationToAllCustomers } from '../config/notifications.js';
import { getCache, setCache, clearCache, TTL } from '../utils/cache.js';
  
const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

export const getVegetables = async (req, res) => {
  try {
    const cacheKey = `vegetables:list:${JSON.stringify(req.query)}`;
    const cached = getCache(cacheKey);
    if (cached) return res.status(200).json(cached);

    const { category, search, isActive, page = 1, limit = 1000 } = req.query;

    let query = {};
    if (category) query.category = category;
    if (search) query.name = { $regex: search, $options: 'i' };
    if (isActive !== undefined) query.isActive = isActive === 'true';

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [vegetables, inventories] = await Promise.all([
      Vegetable.find(query)
        .select('-reviews')
        .skip(skip)
        .limit(parseInt(limit))
        .sort({ name: 1 })
        .lean(),
      Inventory.find({})
        .select('vegetable price marketPrice stockQuantity sellingQuantity sellingUnit showPackLabel')
        .lean()
    ]);

    const inventoryMap = {};
    for (const inv of inventories) {
      inventoryMap[inv.vegetable.toString()] = inv;
    }

    const data = vegetables.map(v => {
      const inv = inventoryMap[v._id.toString()] || {};
      return {
        ...v,
        price: inv.price || 0,
        marketPrice: inv.marketPrice || 0,
        stock: inv.stockQuantity || 0,
        inventoryId: inv._id || null,
        sellingQuantity: inv.sellingQuantity ?? null,
        sellingUnit: inv.sellingUnit ?? null,
        showPackLabel: inv.showPackLabel ?? false
      };
    });

    const response = { success: true, count: data.length, data };
    setCache(cacheKey, response, TTL.MEDIUM);
    res.status(200).json(response);
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching vegetables', error: error.message });
  }
};

export const getVegetableById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid vegetable ID' });
    }

    const cacheKey = `vegetables:id:${id}`;
    const cached = getCache(cacheKey);
    if (cached) return res.status(200).json(cached);

    const [vegetable, inventory] = await Promise.all([
      Vegetable.findById(id).lean(),
      Inventory.findOne({ vegetable: id }).lean()
    ]);

    if (!vegetable) {
      return res.status(404).json({ success: false, message: 'Vegetable not found' });
    }

    const data = {
      ...vegetable,
      price: inventory?.price || 0,
      marketPrice: inventory?.marketPrice || 0,
      stock: inventory?.stockQuantity || 0,
      inventoryId: inventory?._id || null,
      sellingQuantity: inventory?.sellingQuantity ?? null,
      sellingUnit: inventory?.sellingUnit ?? null,
      showPackLabel: inventory?.showPackLabel ?? false
    };

    const response = { success: true, data };
    setCache(cacheKey, response, TTL.MEDIUM);
    res.status(200).json(response);
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching vegetable', error: error.message });
  }
};

export const createVegetable = async (req, res) => {
  try {
    const vegetableData = { ...req.body };

    if (req.file) {
      vegetableData.imageUrl = req.file.path;
    }

    const vegetable = await Vegetable.create(vegetableData);

    await Inventory.create({
      vegetable: vegetable._id,
      stockQuantity: req.body.stockQuantity || 0,
      price: req.body.price || 0,
      marketPrice: req.body.marketPrice || 0,
      sellingQuantity: req.body.sellingQuantity != null ? Number(req.body.sellingQuantity) : null,
      sellingUnit: req.body.sellingUnit || null,
      showPackLabel: req.body.showPackLabel === 'true' || req.body.showPackLabel === true,
      lastUpdatedBy: req.user._id
    });

    clearCache('vegetables:');
    clearCache('inventory:');

    res.status(201).json({
      success: true,
      message: 'Vegetable created successfully',
      data: vegetable
    });

    setImmediate(() => {
      sendNotificationToAllCustomers(
        '🥬 New Product Added!',
        `${vegetable.name} is now available on Dimdot.`
      );
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error creating vegetable', error: error.message });
  }
};

export const updateVegetable = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid vegetable ID' });
    }

    const updateData = { ...req.body };

    if (req.file) {
      updateData.imageUrl = req.file.path;
    }

    const vegetable = await Vegetable.findByIdAndUpdate(id, updateData, {
      new: true,
      runValidators: true
    });

    if (!vegetable) {
      return res.status(404).json({ success: false, message: 'Vegetable not found' });
    }

    if (
      updateData.price !== undefined ||
      updateData.stockQuantity !== undefined ||
      updateData.marketPrice !== undefined ||
      updateData.sellingQuantity !== undefined ||
      updateData.sellingUnit !== undefined ||
      updateData.showPackLabel !== undefined
    ) {
      const updateFields = {};

      if (updateData.price !== undefined) updateFields.price = Number(updateData.price);
      if (updateData.stockQuantity !== undefined) updateFields.stockQuantity = Number(updateData.stockQuantity);
      if (updateData.marketPrice !== undefined) updateFields.marketPrice = Number(updateData.marketPrice);
      if (updateData.sellingQuantity !== undefined) updateFields.sellingQuantity = updateData.sellingQuantity === null || updateData.sellingQuantity === '' ? null : Number(updateData.sellingQuantity);
      if (updateData.sellingUnit !== undefined) updateFields.sellingUnit = updateData.sellingUnit || null;
      if (updateData.showPackLabel !== undefined) updateFields.showPackLabel = updateData.showPackLabel === 'true' || updateData.showPackLabel === true;

      updateFields.lastUpdatedBy = req.user._id;
      updateFields.updatedAt = Date.now();

      await Inventory.findOneAndUpdate(
        { vegetable: id },
        updateFields,
        { new: true, upsert: true }
      );
    }

    clearCache('vegetables:');
    clearCache('inventory:');

    res.status(200).json({
      success: true,
      message: 'Vegetable updated successfully',
      data: vegetable
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error updating vegetable', error: error.message });
  }
};

export const deleteVegetable = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid vegetable ID' });
    }

    const vegetable = await Vegetable.findByIdAndDelete(id);

    if (!vegetable) {
      return res.status(404).json({ success: false, message: 'Vegetable not found' });
    }

    await Inventory.findOneAndDelete({ vegetable: id });

    clearCache('vegetables:');
    clearCache('inventory:');

    res.status(200).json({
      success: true,
      message: 'Vegetable deleted successfully'
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error deleting vegetable', error: error.message });
  }
};

// ─── Review handlers ────────────────────────────────────────────────────────

// POST /api/vegetables/:id/reviews
export const addReview = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid vegetable ID' });
    }

    const { rating, comment } = req.body;
    if (!rating || !comment) {
      return res.status(400).json({ success: false, message: 'Rating and comment are required' });
    }
    if (rating < 1 || rating > 5) {
      return res.status(400).json({ success: false, message: 'Rating must be between 1 and 5' });
    }

    const vegetable = await Vegetable.findById(id);
    if (!vegetable) {
      return res.status(404).json({ success: false, message: 'Vegetable not found' });
    }

    // Prevent duplicate review from same user
    const already = vegetable.reviews.find(
      (r) => r.userId.toString() === req.user._id.toString()
    );
    if (already) {
      return res.status(409).json({ success: false, message: 'You have already reviewed this product' });
    }

    vegetable.reviews.push({
      userId: req.user._id,
      userName: req.user.name || 'Anonymous',
      rating: Number(rating),
      comment: comment.trim(),
    });

    vegetable.calculateAverageRating();
    await vegetable.save();

    clearCache(`vegetables:id:${id}`);
    clearCache('vegetables:list:');

    const newReview = vegetable.reviews[vegetable.reviews.length - 1];
    res.status(201).json({
      success: true,
      message: 'Review added successfully',
      data: newReview,
      averageRating: vegetable.averageRating,
      reviewCount: vegetable.reviewCount,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error adding review', error: error.message });
  }
};

// GET /api/vegetables/:id/reviews
export const getReviews = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid vegetable ID' });
    }

    const vegetable = await Vegetable.findById(id).select('reviews averageRating reviewCount').lean();
    if (!vegetable) {
      return res.status(404).json({ success: false, message: 'Vegetable not found' });
    }

    res.status(200).json({
      success: true,
      data: vegetable.reviews,
      averageRating: vegetable.averageRating,
      reviewCount: vegetable.reviewCount,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching reviews', error: error.message });
  }
};

// PUT /api/vegetables/:id/reviews/:reviewId
export const updateReview = async (req, res) => {
  try {
    const { id, reviewId } = req.params;
    if (!isValidObjectId(id) || !isValidObjectId(reviewId)) {
      return res.status(400).json({ success: false, message: 'Invalid ID' });
    }

    const { rating, comment } = req.body;
    if (!rating || !comment) {
      return res.status(400).json({ success: false, message: 'Rating and comment are required' });
    }
    if (rating < 1 || rating > 5) {
      return res.status(400).json({ success: false, message: 'Rating must be between 1 and 5' });
    }

    const vegetable = await Vegetable.findById(id);
    if (!vegetable) {
      return res.status(404).json({ success: false, message: 'Vegetable not found' });
    }

    const review = vegetable.reviews.id(reviewId);
    if (!review) {
      return res.status(404).json({ success: false, message: 'Review not found' });
    }

    // Only the owner can edit
    if (review.userId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, message: 'Not authorised to edit this review' });
    }

    review.rating = Number(rating);
    review.comment = comment.trim();

    vegetable.calculateAverageRating();
    await vegetable.save();

    clearCache(`vegetables:id:${id}`);
    clearCache('vegetables:list:');

    res.status(200).json({
      success: true,
      message: 'Review updated successfully',
      data: review,
      averageRating: vegetable.averageRating,
      reviewCount: vegetable.reviewCount,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error updating review', error: error.message });
  }
};

// DELETE /api/vegetables/:id/reviews/:reviewId
export const deleteReview = async (req, res) => {
  try {
    const { id, reviewId } = req.params;
    if (!isValidObjectId(id) || !isValidObjectId(reviewId)) {
      return res.status(400).json({ success: false, message: 'Invalid ID' });
    }

    const vegetable = await Vegetable.findById(id);
    if (!vegetable) {
      return res.status(404).json({ success: false, message: 'Vegetable not found' });
    }

    const review = vegetable.reviews.id(reviewId);
    if (!review) {
      return res.status(404).json({ success: false, message: 'Review not found' });
    }

    // Owner or admin can delete
    const isOwner = review.userId.toString() === req.user._id.toString();
    const isAdmin = req.user.role === 'admin';
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Not authorised to delete this review' });
    }

    review.deleteOne();
    vegetable.calculateAverageRating();
    await vegetable.save();

    clearCache(`vegetables:id:${id}`);
    clearCache('vegetables:list:');

    res.status(200).json({
      success: true,
      message: 'Review deleted successfully',
      averageRating: vegetable.averageRating,
      reviewCount: vegetable.reviewCount,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error deleting review', error: error.message });
  }
};