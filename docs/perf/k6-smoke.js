import http from "k6/http";
import { check, sleep } from "k6";

export const options = {
  stages: [
    { duration: "10s", target: 10 },
    { duration: "20s", target: 25 },
    { duration: "10s", target: 0 },
  ],
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<250"],
  },
};

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:3002";

export default function () {
  const health = http.get(`${BASE_URL}/healthz`);
  check(health, { "healthz 200": (r) => r.status === 200 });

  const explore = http.get(`${BASE_URL}/api/v1/repos?limit=20&sort=recent`);
  check(explore, { "explore 200": (r) => r.status === 200 });

  const search = http.get(`${BASE_URL}/api/v1/search?q=demo&type=all&limit=10`);
  check(search, { "search 200": (r) => r.status === 200 });

  sleep(0.2);
}
