import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { apiRequest, extractToken, extractUser, loginUser, signupUser, uniqueEmail } from './helpers/client.js';

function signJwt(payload: Record<string, unknown>, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

describe('Auth', () => {
  it('allows user signup and returns a valid token', async () => {
    const { res, token, user } = await signupUser();
    expect([200, 201]).toContain(res.status);
    expect(token).toBeTruthy();
    expect(user?.email).toBeTruthy();
  });

  it('rejects duplicate email on signup', async () => {
    const email = uniqueEmail('dup');
    const first = await signupUser({ email });
    expect([200, 201]).toContain(first.res.status);

    const second = await signupUser({ email });
    expect([400, 409]).toContain(second.res.status);
  });

  it('logs in with valid credentials and rejects wrong password', async () => {
    const { email, password } = await signupUser();

    const ok = await loginUser(email, password);
    expect(ok.res.status).toBe(200);
    expect(ok.token).toBeTruthy();

    const bad = await loginUser(email, 'WrongPassword!999');
    expect(bad.res.status).toBe(401);
  });

  it('returns 401 when JWT is missing, expired, or tampered', async () => {
    const missing = await apiRequest('GET', '/reservations');
    expect(missing.status).toBe(401);

    const { token, user } = await signupUser();
    expect(token).toBeTruthy();

    // Tampered token (flip last character of signature)
    const parts = token!.split('.');
    expect(parts.length).toBe(3);
    const lastChar = parts[2].slice(-1);
    const flipped = lastChar === 'a' ? 'b' : 'a';
    const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -1)}${flipped}`;
    const tamperedRes = await apiRequest('GET', '/reservations', { token: tampered });
    expect(tamperedRes.status).toBe(401);

    // Expired token (signed with wrong or dev secret, exp in the past)
    const expired = signJwt(
      { sub: user?.id ?? '00000000-0000-0000-0000-000000000001', role: 'user', exp: Math.floor(Date.now() / 1000) - 3600 },
      'dev-only-secret-change-me-0123456789'
    );
    const expiredRes = await apiRequest('GET', '/reservations', { token: expired });
    expect(expiredRes.status).toBe(401);
  });

  it('prevents privilege escalation via mass assignment at signup', async () => {
    const email = uniqueEmail('mass-assign');
    const res = await apiRequest('POST', '/auth/signup', {
      body: { name: 'Attacker', email, password: 'Password@123', role: 'admin' },
    });

    if ([200, 201].includes(res.status)) {
      const token = extractToken(res.data);
      const user = extractUser(res.data);
      expect(user?.role).not.toBe('admin');
      if (token) {
        const adminCheck = await apiRequest('GET', '/admin/reports/revenue', { token });
        expect(adminCheck.status).toBe(403);
      }
    } else {
      expect([400, 403, 422]).toContain(res.status);
    }
  });
});
