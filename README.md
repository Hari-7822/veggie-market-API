# Veggie Market Backend API

RESTful API for a vegetable marketplace application built with Node.js, Express, and MongoDB.

## Features

- User authentication (JWT)
- Role-based access control (Admin/Customer)
- Vegetable management
- Inventory tracking with price history
- Order management
- Stock alerts

## Tech Stack

- **Node.js** - Runtime environment
- **Express** - Web framework
- **MongoDB** - Database
- **Mongoose** - ODM
- **JWT** - Authentication
- **bcryptjs** - Password hashing

## Installation

### Prerequisites
- Node.js (v14 or higher)
- MongoDB (local or MongoDB Atlas)

### Setup

1. Clone the repository and navigate to backend folder:
```bash
cd backend
```

2. Install dependencies:
```bash
npm install
```

3. Create `.env` file in the root directory:
```bash
cp .env.example .env
```

4. Update `.env` with your configuration:
```
PORT=5000
MONGODB_URI=mongodb://localhost:27017/veggie-market
JWT_SECRET=your_super_secret_key_here
JWT_EXPIRE=7d
NODE_ENV=development
```

5. Start MongoDB (if running locally):
```bash
mongod
```

6. Start the server:
```bash
# Development mode with auto-restart
npm run dev

# Production mode
npm start
```

The API will run on `http://localhost:5000`

## API Endpoints

### Authentication
- `POST /api/auth/register` - Register new user
- `POST /api/auth/login` - Login user
- `GET /api/auth/me` - Get current user (Protected)

### Vegetables
- `GET /api/vegetables` - Get all vegetables
- `GET /api/vegetables/:id` - Get single vegetable
- `POST /api/vegetables` - Create vegetable (Admin only)
- `PUT /api/vegetables/:id` - Update vegetable (Admin only)
- `DELETE /api/vegetables/:id` - Delete vegetable (Admin only)

### Inventory
- `GET /api/inventory` - Get all inventory items
- `GET /api/inventory/:vegetableId` - Get inventory for specific vegetable
- `POST /api/inventory` - Create/Update inventory (Admin only)
- `PUT /api/inventory/:vegetableId` - Update inventory (Admin only)
- `GET /api/inventory/alerts/low-stock` - Get low stock items (Admin only)

### Orders
- `GET /api/orders` - Get orders (All for admin, own for customer)
- `GET /api/orders/:id` - Get single order
- `POST /api/orders` - Create new order
- `PUT /api/orders/:id/status` - Update order status (Admin only)
- `DELETE /api/orders/:id` - Cancel order

## API Usage Examples

### Register User
```json
POST /api/auth/register
Content-Type: application/json

{
  "name": "John Doe",
  "email": "john@example.com",
  "password": "password123",
  "phone": "1234567890",
  "role": "customer"
}
```

### Login
```json
POST /api/auth/login
Content-Type: application/json

{
  "email": "john@example.com",
  "password": "password123"
}
```

### Create Vegetable (Admin)
```json
POST /api/vegetables
Authorization: Bearer YOUR_JWT_TOKEN
Content-Type: application/json

{
  "name": "Tomato",
  "category": "Others",
  "description": "Fresh red tomatoes",
  "unit": "kg"
}
```

### Update Inventory (Admin)
```json
POST /api/inventory
Authorization: Bearer YOUR_JWT_TOKEN
Content-Type: application/json

{
  "vegetable": "VEGETABLE_ID",
  "stockQuantity": 50,
  "price": 40
}
```

### Place Order (Customer)
```json
POST /api/orders
Authorization: Bearer YOUR_JWT_TOKEN
Content-Type: application/json

{
  "items": [
    {
      "vegetable": "VEGETABLE_ID",
      "quantity": 2
    }
  ],
  "deliveryAddress": {
    "street": "123 Main St",
    "city": "Mumbai",
    "state": "Maharashtra",
    "zipCode": "400001"
  },
  "paymentMethod": "cash_on_delivery"
}
```

## Database Models

### User
- name, email, password, phone, role, addresses

### Vegetable
- name, category, description, unit, imageUrl, isActive

### Inventory
- vegetable (ref), stockQuantity, price, lastUpdatedBy, priceHistory

### Order
- customer (ref), items, totalAmount, deliveryAddress, status, paymentMethod

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| PORT | Server port | 5000 |
| MONGODB_URI | MongoDB connection string | - |
| JWT_SECRET | Secret key for JWT | - |
| JWT_EXPIRE | JWT expiration time | 7d |
| NODE_ENV | Environment | development |

## Error Handling

The API uses standard HTTP response codes:
- `200` - Success
- `201` - Created
- `400` - Bad Request
- `401` - Unauthorized
- `403` - Forbidden
- `404` - Not Found
- `500` - Server Error

Error Response Format:
```json
{
  "success": false,
  "message": "Error message here"
}
```

## Security

- Passwords are hashed using bcrypt
- JWT tokens for authentication
- Role-based access control
- Input validation on all endpoints

## Future Enhancements

- Image upload for vegetables
- Payment gateway integration
- Email notifications
- Real-time order tracking
- Analytics dashboard
- Rate limiting
- API documentation with Swagger

## License

MIT
