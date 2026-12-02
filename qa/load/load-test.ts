import { apiRequest, extractId, extractList, loginAdmin, signupUser } from '../tests/helpers/client.js';

interface LatencyStats {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

function computeStats(latencies: number[]): LatencyStats {
  if (latencies.length === 0) return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...latencies].sort((a, b) => a - b);
  const idx = (p: number) => Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return {
    count: sorted.length,
    p50Ms: Number(sorted[idx(50)].toFixed(2)),
    p95Ms: Number(sorted[idx(95)].toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function timedRequest(method: string, path: string, opts: Parameters<typeof apiRequest>[2] = {}) {
  const start = performance.now();
  const res = await apiRequest(method, path, opts);
  const ms = performance.now() - start;
  return { res, ms };
}

async function main() {
  console.log('Starting Phase 2 Concurrency & Load Tests...');
  const { token: adminToken } = await loginAdmin();

  // Setup movie + large hall (10 rows x 12 seats = 120 seats)
  const movieRes = await apiRequest('POST', '/admin/movies', {
    token: adminToken,
    body: { title: `Load Movie ${Date.now()}`, durationMinutes: 120 },
  });
  if (![200, 201].includes(movieRes.status)) {
    throw new Error(`Failed to create movie (${movieRes.status}): ${movieRes.rawText}`);
  }
  const movieId = extractId(movieRes.data);

  const hallRes = await apiRequest('POST', '/admin/halls', {
    token: adminToken,
    body: { name: `Load Hall ${Date.now()}`, totalRows: 10, seatsPerRow: 12 },
  });
  if (![200, 201].includes(hallRes.status)) {
    throw new Error(`Failed to create hall (${hallRes.status}): ${hallRes.rawText}`);
  }
  const hallId = extractId(hallRes.data);

  const startTime = new Date(Date.now() + 14 * 86_400_000).toISOString();
  const showtimeRes = await apiRequest('POST', '/admin/showtimes', {
    token: adminToken,
    body: { movieId, hallId, startsAt: startTime, basePrice: 200 },
  });
  if (![200, 201].includes(showtimeRes.status)) {
    throw new Error(`Failed to create showtime (${showtimeRes.status}): ${showtimeRes.rawText}`);
  }
  const showtimeId = extractId(showtimeRes.data);

  const seatMapRes = await apiRequest('GET', `/showtimes/${showtimeId}/seats`);
  const seats = extractList(seatMapRes.data, ['seats', 'seatMap', 'items', 'data']);
  if (seats.length < 101) {
    throw new Error(`Expected >= 101 seats in load hall, got ${seats.length}`);
  }

  // Create 100 users in batches of 20 (to avoid hitting auth rate limit if any, or test it)
  console.log('Creating 100 test users...');
  const userTokens: string[] = [];
  for (let i = 0; i < 100; i += 20) {
    const batch = await Promise.all(
      Array.from({ length: 20 }, () => signupUser())
    );
    for (const u of batch) {
      if (u.token) userTokens.push(u.token);
    }
  }
  console.log(`Created ${userTokens.length} users with tokens.`);
  if (userTokens.length < 50) {
    throw new Error(`Too few users created (${userTokens.length}), possibly rate-limited.`);
  }

  // Scenario 1: 50 users try to book the SAME seat at the same moment
  const contestedSeatId = seats[0].id ?? seats[0].seatId;
  console.log('\n[Scenario 1] 50 users racing for the SAME seat...');
  const race1 = await Promise.all(
    userTokens.slice(0, 50).map((token) =>
      timedRequest('POST', '/reservations', {
        token,
        body: { showtimeId, seatIds: [contestedSeatId] },
      })
    )
  );
  const s1Success = race1.filter((r) => [200, 201].includes(r.res.status)).length;
  const s1Conflicts = race1.filter((r) => r.res.status === 409).length;
  const s1Other = race1.length - s1Success - s1Conflicts;
  console.log(`Scenario 1 result: success=${s1Success} (expected 1), 409=${s1Conflicts}, other=${s1Other}`);
  console.log('Scenario 1 latency:', computeStats(race1.map((r) => r.ms)));

  // Scenario 2: 100 users book DIFFERENT seats in one showtime
  const distinctSeats = seats.slice(1, 101);
  console.log('\n[Scenario 2] 100 users booking DIFFERENT seats concurrently...');
  const race2 = await Promise.all(
    distinctSeats.map((seat: any, idx: number) =>
      timedRequest('POST', '/reservations', {
        token: userTokens[idx % userTokens.length],
        body: { showtimeId, seatIds: [seat.id ?? seat.seatId] },
      })
    )
  );
  const s2Success = race2.filter((r) => [200, 201].includes(r.res.status)).length;
  const s2Failed = race2.length - s2Success;
  console.log(`Scenario 2 result: success=${s2Success} (expected 100), failed=${s2Failed}`);
  console.log('Scenario 2 latency:', computeStats(race2.map((r) => r.ms)));

  // Scenario 3: Overlapping showtime creation raced in parallel
  console.log('\n[Scenario 3] 10 concurrent overlapping showtime creations...');
  const raceStartTime = new Date(Date.now() + 20 * 86_400_000).toISOString();
  const race3 = await Promise.all(
    Array.from({ length: 10 }, () =>
      timedRequest('POST', '/admin/showtimes', {
        token: adminToken,
        body: { movieId, hallId, startsAt: raceStartTime, basePrice: 200 },
      })
    )
  );
  const s3Success = race3.filter((r) => [200, 201].includes(r.res.status)).length;
  const s3Conflicts = race3.filter((r) => r.res.status === 409).length;
  console.log(`Scenario 3 result: success=${s3Success} (expected <= 1), 409=${s3Conflicts}`);

  // Scenario 4: Main endpoints latency (GET /movies, GET /showtimes, GET /showtimes/:id/seats, GET /health)
  console.log('\n[Scenario 4] Latency benchmark on main read endpoints (30 requests each)...');
  const endpoints = [
    '/health',
    '/movies',
    `/showtimes?date=${startTime.slice(0, 10)}`,
    `/showtimes/${showtimeId}/seats`,
  ];
  for (const ep of endpoints) {
    const results = await Promise.all(Array.from({ length: 30 }, () => timedRequest('GET', ep)));
    console.log(`${ep}:`, computeStats(results.map((r) => r.ms)));
  }
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
