import express from 'express';
import authMiddleware from '../middleware/auth.js';
import isAdmin from '../middleware/isAdmin.js';
import { isUuid } from '../services/leads.service.js';
import {
    addNote, deleteNote, deleteReply, listPeople, listReplies, markDone, personDetail, saveReply, setFollowUp,
} from '../services/crm.service.js';

/*
 * /api/crm: the admin Customers section (docs/crm.md). Admins only.
 * A person is addressed by any of their keys (u:<user id>, p:<phone>,
 * e:<email>), URL-encoded.
 */

// Input problems (400) and unknown people (404) get their message; anything
// else goes to errorHandler, which logs it and hides the details.
const handle = (fn) => async (req, res, next) => {
    try {
        await fn(req, res);
    } catch (err) {
        if (err.status === 400 || err.status === 404) return res.status(err.status).json({ error: err.message });
        next(err);
    }
};

const router = express.Router();
router.use(authMiddleware, isAdmin);

router.get('/people', handle(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await listPeople());
}));

router.get('/people/:key', handle(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await personDetail(req.params.key));
}));

router.put('/people/:key/follow-up', handle(async (req, res) => {
    res.json(await setFollowUp(req.params.key, req.body || {}, req.userId));
}));

router.post('/people/:key/done', handle(async (req, res) => {
    res.json(await markDone(req.params.key, req.userId, { upTo: req.body?.upTo }));
}));

router.post('/people/:key/notes', handle(async (req, res) => {
    res.status(201).json(await addNote(req.params.key, req.body?.body, req.userId));
}));

router.delete('/notes/:id', handle(async (req, res) => {
    if (!isUuid(req.params.id) || !(await deleteNote(req.params.id))) return res.status(404).json({ error: 'Note not found' });
    res.status(204).end();
}));

router.get('/replies', handle(async (req, res) => {
    res.json(await listReplies());
}));

router.post('/replies', handle(async (req, res) => {
    res.status(201).json(await saveReply(null, req.body || {}));
}));

router.put('/replies/:id', handle(async (req, res) => {
    const saved = isUuid(req.params.id) ? await saveReply(req.params.id, req.body || {}) : null;
    if (!saved) return res.status(404).json({ error: 'Saved reply not found' });
    res.json(saved);
}));

router.delete('/replies/:id', handle(async (req, res) => {
    if (!isUuid(req.params.id) || !(await deleteReply(req.params.id))) return res.status(404).json({ error: 'Saved reply not found' });
    res.status(204).end();
}));

export default router;
