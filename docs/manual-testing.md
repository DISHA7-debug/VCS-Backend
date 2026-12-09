# Manual API & Auth Testing Guide (`curl` + Mailpit)

This guide provides copy-paste `curl` commands (verified against the local Docker Compose stack) to exercise every Phase 1B authentication, authorization, email, and repository flow manually.

> **Prerequisite:** Keep `NODE_ENV=development` locally so the `HttpOnly` refresh cookie (`rsp_refresh`) is accepted by `curl` over plain `http://localhost:3002`.

## 0. Start Local Stack & Server

```bash
docker compose up -d
cp -n .env.example .env
# Generate secrets in .env (min 32 chars each):
# openssl rand -hex 32
npm run build && npm start
```

Set convenience shell variables in a second terminal:

```bash
export API="http://localhost:3002"
export MAILPIT="http://localhost:8025"
export JAR="/tmp/reposphere-cookies.txt"
rm -f "$JAR" /tmp/reposphere-cookies-stale.txt
```

## 1. Register (Alice)

```bash
REG_JSON=$(curl -sS -c "$JAR" -X POST "$API/api/v1/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"username":"alice-demo","email":"alice-demo@example.com","password":"Strong!Password2026"}')
echo "$REG_JSON"
export TOKEN=$(node -e 'console.log(JSON.parse(process.argv[1]).accessToken)' "$REG_JSON")
```

Expected: `201 Created`, access token in JSON, `rsp_refresh` saved to `$JAR`, `"emailVerified": false`.

*(Optional — anti-enumeration test:)* registering again with the same email returns `202` (`"Check your email for verification instructions."`) with no cookie/token, and emails Alice a notice.

## 2. Read Verification Email in Mailpit

Open [http://localhost:8025](http://localhost:8025) in a browser, or fetch the token via Mailpit's API:

```bash
MSG_ID=$(curl -sS "$MAILPIT/api/v1/messages" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.messages[0].ID)')
export VERIFY_TOKEN=$(curl -sS "$MAILPIT/api/v1/message/$MSG_ID" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.Text.match(/token=([a-f0-9]+)/i)[1])')
echo "VERIFY_TOKEN=$VERIFY_TOKEN"
```

## 3. Verify Email

*(Before verifying, `POST /api/v1/repos` with `"visibility":"public"` returns `403 EMAIL_NOT_VERIFIED` when `REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS=true`.)*

```bash
curl -sS -i -X POST "$API/api/v1/auth/verify-email" \
  -H "Content-Type: application/json" \
  -d "{\"token\":\"$VERIFY_TOKEN\"}"
```

Expected: `200 OK` (`{"ok":true}`). Re-running with the same token returns `400 INVALID_ACTION_TOKEN`.

## 4. Login (Cookie Jar)

```bash
LOGIN_JSON=$(curl -sS -c "$JAR" -X POST "$API/api/v1/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"email":"alice-demo@example.com","password":"Strong!Password2026"}')
echo "$LOGIN_JSON"
export TOKEN=$(node -e 'console.log(JSON.parse(process.argv[1]).accessToken)' "$LOGIN_JSON")
```

Expected: `200 OK`, `"emailVerified": true`, `Cache-Control: no-store`, refresh cookie written to `$JAR`.

## 5. Refresh Token Rotation

Save a copy of the pre-refresh cookie jar so we can test reuse detection in Step 8:

```bash
cp "$JAR" /tmp/reposphere-cookies-stale.txt
REFRESH_JSON=$(curl -sS -b "$JAR" -c "$JAR" -X POST "$API/api/v1/auth/refresh")
echo "$REFRESH_JSON"
export TOKEN=$(node -e 'console.log(JSON.parse(process.argv[1]).accessToken)' "$REFRESH_JSON")
```

Expected: `200 OK`, new `accessToken` + rotated `rsp_refresh` cookie saved to `$JAR`.

## 6. Refresh-Token Reuse Detection

Replay the stale cookie from Step 5:

```bash
curl -sS -i -b /tmp/reposphere-cookies-stale.txt -X POST "$API/api/v1/auth/refresh"
```

Expected: `401 Unauthorized` with `"code":"REFRESH_REUSE_DETECTED"`. Now confirm the legitimate rotated cookie in `$JAR` was **also** revoked:

```bash
curl -sS -i -b "$JAR" -X POST "$API/api/v1/auth/refresh"
```

Expected: `401 Unauthorized` (`"code":"INVALID_REFRESH_TOKEN"`).

## 7. Logout (Single Session)

Log in again, verify active session works, then log out:

```bash
LOGIN_JSON=$(curl -sS -c "$JAR" -X POST "$API/api/v1/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"email":"alice-demo@example.com","password":"Strong!Password2026"}')
export TOKEN=$(node -e 'console.log(JSON.parse(process.argv[1]).accessToken)' "$LOGIN_JSON")

curl -sS -i -b "$JAR" -c "$JAR" -X POST "$API/api/v1/auth/logout"
```

Expected: `200 OK` (`{"ok":true}`) and cleared cookie; subsequent `/api/v1/auth/refresh` fails with `401`.

## 8. Logout-All (Revokes All Families + Bumps `tokenVersion`)

```bash
LOGIN_JSON=$(curl -sS -c "$JAR" -X POST "$API/api/v1/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"email":"alice-demo@example.com","password":"Strong!Password2026"}')
export TOKEN=$(node -e 'console.log(JSON.parse(process.argv[1]).accessToken)' "$LOGIN_JSON")

curl -sS -i -X POST "$API/api/v1/auth/logout-all" \
  -H "Authorization: Bearer $TOKEN"

# Old access JWT must immediately return 401:
curl -sS -i -H "Authorization: Bearer $TOKEN" "$API/api/v1/me"
```

Expected: `200 OK` on `/logout-all`, then `401 Unauthorized` on `/api/v1/me`.

## 9. Forgot & Reset Password

```bash
curl -sS -i -X POST "$API/api/v1/auth/forgot-password" \
  -H "Content-Type: application/json" \
  -d '{"email":"alice-demo@example.com"}'

RESET_MSG_ID=$(curl -sS "$MAILPIT/api/v1/messages" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.messages[0].ID)')
export RESET_TOKEN=$(curl -sS "$MAILPIT/api/v1/message/$RESET_MSG_ID" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.Text.match(/token=([a-f0-9]+)/i)[1])')

curl -sS -i -X POST "$API/api/v1/auth/reset-password" \
  -H "Content-Type: application/json" \
  -d "{\"token\":\"$RESET_TOKEN\",\"password\":\"NewStrong!Password2026\"}"

# Log in with the new password:
LOGIN_JSON=$(curl -sS -c "$JAR" -X POST "$API/api/v1/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"email":"alice-demo@example.com","password":"NewStrong!Password2026"}')
export TOKEN=$(node -e 'console.log(JSON.parse(process.argv[1]).accessToken)' "$LOGIN_JSON")
```

Expected: `202 Accepted` on `/forgot-password`, `200 OK` on `/reset-password` (plus `"Your RepoSphere password changed"` email in Mailpit), and `200 OK` on login with the new password.

## 10. Create Public & Private Repositories

```bash
curl -sS -i -X POST "$API/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"demo-public","visibility":"public","description":"Public test repo"}'

curl -sS -i -X POST "$API/api/v1/repos" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"demo-private","visibility":"private","description":"Secret test repo"}'
```

Expected: `201 Created` for both (`owner.username = "alice-demo"`).

## 11. IDOR Attempt by a Second User

Register a second user (`bob-attacker`) and attempt to view/modify Alice's repositories:

```bash
BOB_JSON=$(curl -sS -X POST "$API/api/v1/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"username":"bob-attacker","email":"bob-attacker@example.com","password":"Strong!Password2026"}')
export BOB_TOKEN=$(node -e 'console.log(JSON.parse(process.argv[1]).accessToken)' "$BOB_JSON")

# Attempt to mutate Alice's public repo -> 403 FORBIDDEN:
curl -sS -i -X PATCH "$API/api/v1/repos/alice-demo/demo-public" \
  -H "Authorization: Bearer $BOB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"description":"hijacked"}'

# Attempt to read Alice's private repo -> 404 NOT_FOUND (hides existence):
curl -sS -i -X GET "$API/api/v1/repos/alice-demo/demo-private" \
  -H "Authorization: Bearer $BOB_TOKEN"
```

Expected: `403 FORBIDDEN` on public repo settings, and `404 NOT_FOUND` on the private repo.

## 12. Phase 2C CLI Workflow (`login`, `init`, `add`, `commit`, `push`, `clone`, `pull`)

1. Mint a `repo:write` Personal Access Token (requires a JWT access token from Step 4):

```bash
PAT_JSON=$(curl -sS -X POST "$API/api/v1/me/tokens" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"cli-demo","scopes":["repo:write"]}')
export PAT=$(node -e 'console.log(JSON.parse(process.argv[1]).token)' "$PAT_JSON")
```

2. Build the standalone CLI bundle (`cli/dist/cli.js`) and authenticate cleanly without passing the token as a CLI flag:

```bash
npm run build
printf '%s\n' "$PAT" | node cli/dist/cli.js login --api "$API" --token-stdin
ls -la "${XDG_CONFIG_HOME:-$HOME/.config}/reposphere/credentials.json"   # mode must be -rw------- (0600)
```

3. Initialize a local repository, commit files, and push to `alice-demo/demo-public`:

```bash
mkdir -p /tmp/reposphere-cli-src /tmp/reposphere-cli-dst
cd /tmp/reposphere-cli-src
node "$OLDPWD/cli/dist/cli.js" init --remote "$API/alice-demo/demo-public"
echo "# Hello from RepoSphere CLI" > README.md
echo "node_modules/" > .reposphereignore
node "$OLDPWD/cli/dist/cli.js" add .
node "$OLDPWD/cli/dist/cli.js" status
node "$OLDPWD/cli/dist/cli.js" commit -m "Initial CLI commit" --author-name "Alice" --author-email "alice-demo@example.com"
node "$OLDPWD/cli/dist/cli.js" log
node "$OLDPWD/cli/dist/cli.js" push
```

4. Clone into a fresh folder elsewhere and verify identical files, then test incremental `push` + `pull`:

```bash
node "$OLDPWD/cli/dist/cli.js" clone "$API/alice-demo/demo-public" /tmp/reposphere-cli-dst/repo
diff -ru -x .reposphere /tmp/reposphere-cli-src /tmp/reposphere-cli-dst/repo

echo "v2" >> /tmp/reposphere-cli-src/README.md
node "$OLDPWD/cli/dist/cli.js" add README.md
node "$OLDPWD/cli/dist/cli.js" commit -m "Update README" --author-name "Alice" --author-email "alice-demo@example.com"
node "$OLDPWD/cli/dist/cli.js" push

cd /tmp/reposphere-cli-dst/repo
node "$OLDPWD/cli/dist/cli.js" pull
```

