import mongoose from 'mongoose';

const vegetableSchema = new mongoose.Schema({
  name: {
    type: String,
    required: [true, 'Please provide vegetable name'],
    trim: true
  },
  nameTamil: {
    type: String,
    trim: true,
    default: ''
  },
  nameTanglish: {
    type: String,
    trim: true,
    default: ''
  },
  category: {
    type: String,
    required: [true, 'Please provide category']
  },
  description: {
    type: String,
    required: [true, 'Please provide description']
  },
  unit: {
    type: String,
    required: [true, 'Please provide unit'],
    enum: ['kg', 'gram', 'piece', 'bunch', 'dozen']
  },
  imageUrl: {
    type: String,
    default: 'https://placehold.co/1000x1000/png?text=No+Image'
  },
  price: {
    type: Number,
    default: 0,
    min: 0
  },
  reviews: [{
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },
    userName: {
      type: String,
      required: true
    },
    rating: {
      type: Number,
      required: true,
      min: 1,
      max: 5
    },
    comment: {
      type: String,
      required: true,
      trim: true
    },
    createdAt: {
      type: Date,
      default: Date.now
    }
  }],
  averageRating: {
    type: Number,
    default: 0,
    min: 0,
    max: 5
  },
  reviewCount: {
    type: Number,
    default: 0,
    min: 0
  },
  isActive: {
    type: Boolean,
    default: true
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
});

// Method to calculate average rating
vegetableSchema.methods.calculateAverageRating = function () {
  if (this.reviews.length === 0) {
    this.averageRating = 0;
    this.reviewCount = 0;
  } else {
    const sum = this.reviews.reduce((acc, review) => acc + review.rating, 0);
    this.averageRating = parseFloat((sum / this.reviews.length).toFixed(1));
    this.reviewCount = this.reviews.length;
  }
};

vegetableSchema.pre('save', function (next) {
  this.updatedAt = Date.now();
  next();
});

export default mongoose.model('Vegetable', vegetableSchema);
