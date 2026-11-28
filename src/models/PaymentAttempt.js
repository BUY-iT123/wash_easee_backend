import mongoose from 'mongoose';

const paymentAttemptSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  amountKobo: { type: Number, required: true, immutable: true },
  currency: { type: String, enum: ['NGN'], default: 'NGN' },
  status: { type: String, enum: ['pending', 'paid', 'expired', 'review', 'failed'], default: 'pending', index: true },
  expiresAt: { type: Date, required: true, index: true },
  paidAt: { type: Date, default: null },
  subscriptionExpiresAt: { type: Date, default: null },
  providerTransactionId: { type: Number, default: null },
  providerReference: { type: String, default: null },
  failureReason: { type: String, default: null },
}, { timestamps: true, versionKey: false });

paymentAttemptSchema.index({ userId: 1, createdAt: -1 });
paymentAttemptSchema.index(
  { providerTransactionId: 1 },
  { unique: true, partialFilterExpression: { providerTransactionId: { $type: 'number' } } },
);

export default mongoose.model('PaymentAttempt', paymentAttemptSchema);
