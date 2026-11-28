import mongoose from 'mongoose';

const paymentReceiptSchema = new mongoose.Schema({
  providerTransactionId: { type: Number, required: true, unique: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  attemptId: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentAttempt', default: null },
  amountKobo: { type: Number, required: true },
  currency: { type: String, default: 'NGN' },
  providerReference: { type: String, default: null },
  receivedAt: { type: Date, default: Date.now },
  outcome: { type: String, enum: ['matched', 'late', 'amount_mismatch', 'unmatched'], required: true },
}, { timestamps: true, versionKey: false });

export default mongoose.model('PaymentReceipt', paymentReceiptSchema);
