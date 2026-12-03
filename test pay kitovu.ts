export KITOVUPAY_API_KEY='1aad80c4c0bd95f0920dbf199c66d91754e23fb584f12d6ab76d26085909d2e8'
export KITOVUPAY_API_SECRET='6c6384b69a1f728b06e3c182d864eeb2f57015084c8a80b37b1cc9319f80b46c'


api_path='/merchant-transaction/merchant/disbursement/mobile_money'
body='{"amount":100,"payment_rail":"mtn","recipient_account_issuer":"mtn","recipient_account_name":"Imanishimwe NOEL","recipient_account_number":"250786729283","description":"Testing disbursement","callbackUrl":"https://YOUR_REACHABLE_HTTPS_CALLBACK","externalId":"7654329"}'
timestamp="$(python3 -c 'import time; print(int(time.time() * 1000))')"

signature="$(python3 - "$api_path" "$body" <<'PY'
import hashlib, hmac, json, os, sys
p, body_text = sys.argv[1], sys.argv[2]
payload = json.dumps({"method": "POST", "path": p, "body": json.loads(body_text)},
                     separators=(",", ":"), ensure_ascii=False)
print(hmac.new(os.environ["KITOVUPAY_API_SECRET"].encode(), payload.encode(), hashlib.sha256).hexdigest())
PY
)"

curl -i "https://gateway.uat.kitovupay.com${api_path}" \
  -H 'Content-Type: application/json' \
  -H "x-api-key: ${KITOVUPAY_API_KEY}" \
  -H "x-api-timestamp: ${timestamp}" \
  -H "x-api-signature: ${signature}" \
  --data-raw "${body}"