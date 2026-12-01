import mongoose from 'mongoose';

const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, minlength: 1, maxlength: 80 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 254 },
  phone: { type: String, trim: true, default: '', maxlength: 16 },
  passwordHash: { type: String, required: true, select: false },
  pickupAddress: { type: String, required: true, trim: true, maxlength: 300 },
  subscriptionStatus: { type: String, enum: ['inactive', 'active'], default: 'inactive' },
  nextBillingDate: { type: Date, default: null },
  subscriptionStartsAt: { type: Date, default: null },
  subscriptionExpiresAt: { type: Date, default: null },
  subscriptionPaymentAttemptId: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentAttempt', default: null },
  paystackCustomerCode: { type: String, default: null, select: false },
  paystackAccountName: { type: String, default: null, select: false },
  paystackAccountNumber: { type: String, default: null, select: false },
  paystackBankName: { type: String, default: null, select: false },
  paystackDedicatedAccountId: { type: String, default: null, select: false }
}, { timestamps: true, versionKey: false });

export default mongoose.model('User', userSchema);
