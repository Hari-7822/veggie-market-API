import mongoose from 'mongoose';

const inventorySchema = new mongoose.Schema({
  vegetable: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Vegetable',
    required: true
  },
  stockQuantity: {
    type: Number,
    required: [true, 'Please provide stock quantity'],
    min: 0,
    default: 0
  },
  price: {
    type: Number,
    required: [true, 'Please provide price'],
    min: 0
  },
  marketPrice: {
    type: Number,
    default: 0,
    min: 0
  },
  lastUpdatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  updatedAt: {
    type: Date,
    default: Date.now
  },
  sellingQuantity: {
    type: Number,
    default: null,
    min: 0
  },
  sellingUnit: {
    type: String,
    default: null,
    enum: [null, 'g', 'kg', 'piece', 'bunch', 'dozen']
  },
  showPackLabel: {
    type: Boolean,
    default: false
  },
  priceHistory: [{
    price: Number,
    date: {
      type: Date,
      default: Date.now
    }
  }]
});

inventorySchema.pre('save', function(next) {
  this.updatedAt = Date.now();
  next();
});

// Index for faster queries
inventorySchema.index({ vegetable: 1 });

export default mongoose.model('Inventory', inventorySchema);
