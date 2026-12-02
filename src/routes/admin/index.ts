import { Router } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth';
import { adminGenresRouter } from '../genres';
import { adminMoviesRouter } from '../movies';
import { adminShowtimesRouter } from '../showtimes';
import { adminHallsRouter } from './halls';
import { adminReportsRouter } from './reports';
import { adminReservationsRouter } from './reservations';
import { adminUsersRouter } from './users';

export const adminRouter = Router();
adminRouter.use(requireAuth, requireRole('admin'));
adminRouter.use('/users', adminUsersRouter);
adminRouter.use('/movies', adminMoviesRouter);
adminRouter.use('/genres', adminGenresRouter);
adminRouter.use('/halls', adminHallsRouter);
adminRouter.use('/showtimes', adminShowtimesRouter);
adminRouter.use('/reservations', adminReservationsRouter);
adminRouter.use('/reports', adminReportsRouter);
