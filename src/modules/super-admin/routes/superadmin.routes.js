import express from 'express';
import { getSuperAdminStats } from '../controllers/stats.controller.js';
import { protect, authorize } from '../../../middlewares/auth.middleware.js';
import { USER_ROLES } from '../../../config/constants.js';


const router = express.Router();

// Only Super Admins should be able to see these global numbers
router.get('/stats', protect, authorize(USER_ROLES.SUPER_ADMIN), getSuperAdminStats);

export default router;