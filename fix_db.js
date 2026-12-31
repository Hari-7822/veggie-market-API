import mongoose from 'mongoose';

mongoose.connect('mongodb+srv://harijothivenkatraman_db_user:m4054dw9CG32MUbp@dimdot.ovz5e5g.mongodb.net/test?appName=DImDot').then(async () => {
    const User = mongoose.connection.collection('users');
    const res = await User.updateMany(
        { 'subscription.isActive': false },
        { $set: { 'appSubscription.status': 'cancelled' } }
    );
    console.log("Updated users:", res.modifiedCount);
    process.exit(0);
});
