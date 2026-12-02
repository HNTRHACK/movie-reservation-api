import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { pool } from '../src/db/pool';
import { makeUser, uniq } from './helpers';

const app = createApp();
afterAll(() => pool.end());

describe('auth', () => {
  const email = `${uniq('alice')}@Test.dev`;
  const password = 'correct horse battery';

  it('signs up a new user (201) and rejects a duplicate email case-insensitively (409)', async () => {
    const res = await request(app).post('/auth/signup').send({ name: 'Alice', email, password });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ name: 'Alice', email: email.toLowerCase(), role: 'user' });
    expect(res.body.user.password_hash).toBeUndefined();
    expect(res.body.token).toEqual(expect.any(String));

    const dup = await request(app).post('/auth/signup').send({ name: 'A2', email: email.toUpperCase(), password });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('validates signup input (400 with details)', async () => {
    const res = await request(app).post('/auth/signup').send({ name: '', email: 'nope', password: 'short' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.map((d: { path: string }) => d.path).sort()).toEqual(['email', 'name', 'password']);
  });

  it('logs in and returns a JWT usable on /auth/me', async () => {
    const login = await request(app).post('/auth/login').send({ email, password });
    expect(login.status).toBe(200);
    const me = await request(app).get('/auth/me').set('Authorization', `Bearer ${login.body.token}`);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(email.toLowerCase());
  });

  it('rejects a bad password and an unknown email with the same 401', async () => {
    const bad = await request(app).post('/auth/login').send({ email, password: 'wrong password!' });
    const unknown = await request(app).post('/auth/login').send({ email: 'ghost@test.dev', password });
    expect(bad.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(bad.body).toEqual(unknown.body);
  });

  it('rejects missing and tampered tokens', async () => {
    expect((await request(app).get('/auth/me')).status).toBe(401);
    const { token } = await makeUser();
    const tampered = token.slice(0, -3) + (token.endsWith('aaa') ? 'bbb' : 'aaa');
    expect((await request(app).get('/auth/me').set('Authorization', `Bearer ${tampered}`)).status).toBe(401);
  });
});

describe('roles', () => {
  it('blocks non-admins from admin routes (403)', async () => {
    const user = await makeUser();
    const res = await request(app).patch(`/admin/users/${user.id}/role`).set(user.auth).send({ role: 'admin' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('lets an admin promote and demote others, but not demote themselves', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const promote = await request(app).patch(`/admin/users/${user.id}/role`).set(admin.auth).send({ role: 'admin' });
    expect(promote.status).toBe(200);
    expect(promote.body.user.role).toBe('admin');

    // The promoted user's existing token now grants admin access (role is read from the DB).
    const asNewAdmin = await request(app).patch(`/admin/users/${user.id}/role`).set(user.auth).send({ role: 'admin' });
    expect(asNewAdmin.status).toBe(200);

    const demote = await request(app).patch(`/admin/users/${user.id}/role`).set(admin.auth).send({ role: 'user' });
    expect(demote.body.user.role).toBe('user');

    const self = await request(app).patch(`/admin/users/${admin.id}/role`).set(admin.auth).send({ role: 'user' });
    expect(self.status).toBe(400);
    expect(self.body.error.code).toBe('CANNOT_DEMOTE_SELF');

    const missing = await request(app).patch(`/admin/users/999999/role`).set(admin.auth).send({ role: 'user' });
    expect(missing.status).toBe(404);
  });
});
