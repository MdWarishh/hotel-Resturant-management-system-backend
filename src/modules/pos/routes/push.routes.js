import express from 'express';
import { protect } from '../../../middlewares/auth.middleware.js';
import {
  getVapidPublicKey,
  subscribe,
  unsubscribe,
} from '../controllers/push.controller.js';

const router = express.Router();

// Public (login se pehle bhi chal sake)
router.get('/vapid-public-key', getVapidPublicKey);

// Protected
router.post('/subscribe', protect, subscribe);
router.post('/unsubscribe', protect, unsubscribe);

export default router;