import Inventory from '../models/Inventory.js';
import { sendNotificationToAllCustomers } from '../config/notifications.js';
import { getCache, setCache, clearCache, TTL } from '../utils/cache.js';

export const getAllInventory = async (req, res) => {
  try {
    const cacheKey = 'inventory:all';
    const cached = getCache(cacheKey);
    if (cached) return res.status(200).json(cached);

    const inventory = await Inventory.find().populate('vegetable', '-reviews').populate('lastUpdatedBy', 'name').sort({ updatedAt: -1 });
    const result = { success: true, count: inventory.length, data: inventory };
    setCache(cacheKey, result, TTL.MEDIUM);
    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching inventory', error: error.message });
  }
};

export const getInventoryByVegetable = async (req, res) => {
  try {
    const cacheKey = `inventory:veg:${req.params.vegetableId}`;
    const cached = getCache(cacheKey);
    if (cached) return res.status(200).json(cached);

    const inventory = await Inventory.findOne({ vegetable: req.params.vegetableId }).populate('vegetable', '-reviews').populate('lastUpdatedBy', 'name');
    if (!inventory) return res.status(404).json({ success: false, message: 'Inventory not found for this vegetable' });

    const result = { success: true, data: inventory };
    setCache(cacheKey, result, TTL.MEDIUM);
    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching inventory', error: error.message });
  }
};

export const upsertInventory = async (req, res) => {
  try {
    const { vegetable, stockQuantity, price, marketPrice, sellingQuantity, sellingUnit, showPackLabel } = req.body;

    const norm = (v) => (v === 'null' || v === '' || v === undefined) ? null : v;
    const normSellingQuantity = norm(sellingQuantity);
    const normSellingUnit     = norm(sellingUnit);

    let inventory = await Inventory.findOne({ vegetable });
    if (inventory) {
      if (price !== inventory.price) inventory.priceHistory.push({ price: inventory.price });
      inventory.stockQuantity = stockQuantity;
      inventory.price = price;
      if (marketPrice     !== undefined) inventory.marketPrice     = marketPrice;
      if (sellingQuantity !== undefined) inventory.sellingQuantity = normSellingQuantity;
      if (sellingUnit     !== undefined) inventory.sellingUnit     = normSellingUnit;
      if (showPackLabel   !== undefined) inventory.showPackLabel   = showPackLabel === true || showPackLabel === 'true';
      inventory.lastUpdatedBy = req.user.id;
      await inventory.save();
    } else {
      inventory = await Inventory.create({
        vegetable, stockQuantity, price,
        marketPrice:     marketPrice ?? 0,
        sellingQuantity: normSellingQuantity,
        sellingUnit:     normSellingUnit,
        showPackLabel:   showPackLabel === true || showPackLabel === 'true',
        lastUpdatedBy:   req.user.id
      });
    }
    await inventory.populate('vegetable', '-reviews');

    clearCache('inventory:');
    clearCache('vegetables:');

    res.status(200).json({ success: true, message: 'Inventory updated successfully', data: inventory });
    const vegName = inventory.vegetable?.name || 'A product';
    sendNotificationToAllCustomers('📦 Inventory Updated!', `${vegName} stock has been updated. Check the latest availability!`);
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error updating inventory', error: error.message });
  }
};

export const updateInventory = async (req, res) => {
  try {
    const { stockQuantity, price, marketPrice, sellingQuantity, sellingUnit, showPackLabel } = req.body;

    const norm = (v) => (v === 'null' || v === '' || v === undefined) ? null : v;

    let inventory = await Inventory.findOne({ vegetable: req.params.vegetableId });
    if (!inventory) return res.status(404).json({ success: false, message: 'Inventory not found' });
    if (price && price !== inventory.price) { inventory.priceHistory.push({ price: inventory.price }); inventory.price = price; }
    if (stockQuantity   !== undefined) inventory.stockQuantity   = stockQuantity;
    if (marketPrice     !== undefined) inventory.marketPrice     = marketPrice;
    if (sellingQuantity !== undefined) inventory.sellingQuantity = norm(sellingQuantity);
    if (sellingUnit     !== undefined) inventory.sellingUnit     = norm(sellingUnit);
    if (showPackLabel   !== undefined) inventory.showPackLabel   = showPackLabel === true || showPackLabel === 'true';
    inventory.lastUpdatedBy = req.user.id;
    await inventory.save();
    await inventory.populate('vegetable', '-reviews');

    clearCache('inventory:');
    clearCache('vegetables:');

    res.status(200).json({ success: true, message: 'Inventory updated successfully', data: inventory });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error updating inventory', error: error.message });
  }
};

export const getLowStock = async (req, res) => {
  try {
    const threshold = parseInt(req.query.threshold) || 10;
    const cacheKey = `inventory:low_stock:${threshold}`;
    const cached = getCache(cacheKey);
    if (cached) return res.status(200).json(cached);

    const lowStock = await Inventory.find({ stockQuantity: { $lte: threshold } }).populate('vegetable', '-reviews').sort({ stockQuantity: 1 });
    const result = { success: true, count: lowStock.length, data: lowStock };
    setCache(cacheKey, result, TTL.SHORT);
    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching low stock items', error: error.message });
  }
};