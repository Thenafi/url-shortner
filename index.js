/**
 * Cloudflare Worker URL Shortener
 * Zero CSS, simple interface with Supabase backend
 */

// Paths the worker uses itself; they can never be short codes
const RESERVED_CODES = new Set(['short', 'api-short', 'api-docs']);
// Allowed characters for custom short codes
const SHORT_CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// Helper: Generate random short code (cryptographically random, no modulo bias)
function generateShortCode(length = 6) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const limit = 256 - (256 % chars.length);
  let code = '';
  while (code.length < length) {
    const bytes = crypto.getRandomValues(new Uint8Array(length * 2));
    for (const byte of bytes) {
      if (byte < limit && code.length < length) {
        code += chars[byte % chars.length];
      }
    }
  }
  return code;
}

// Helper: Escape text for safe use inside HTML (element content and quoted attributes)
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Helper: HTML response with headers that stop the page being framed or sniffed
function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=UTF-8',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin'
    }
  });
}

// Helper: Returns an error message if the URL is not an absolute http(s) URL, else null
function validateDestinationUrl(value) {
  if (!value) return 'URL is required.';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return 'URL must be a full address starting with http:// or https://.';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'URL must start with http:// or https://.';
  }
  return null;
}

// Helper: Returns an error message if a custom short code is not allowed, else null
function validateCustomCode(code) {
  if (!SHORT_CODE_PATTERN.test(code)) {
    return 'Custom short code may only use letters, numbers, "-" and "_" (max 64 characters).';
  }
  if (RESERVED_CODES.has(code.toLowerCase())) {
    return `"${code}" is reserved. Please choose a different code.`;
  }
  return null;
}

// Helper: Constant-time string comparison (avoids leaking secrets through timing)
function safeEqual(a, b) {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(String(a));
  const bBytes = encoder.encode(String(b));
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < bBytes.length; i++) {
    diff |= (aBytes[i] ?? 0) ^ bBytes[i];
  }
  return diff === 0;
}

// Helper: Basic Auth verification
function verifyBasicAuth(request, env) {
  // Refuse everything if the credentials are not configured
  if (!env.BASIC_AUTH_USER || !env.BASIC_AUTH_PASS) {
    return false;
  }

  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Basic ')) {
    return false;
  }

  let credentials;
  try {
    credentials = atob(authHeader.substring(6));
  } catch {
    return false; // Malformed base64
  }

  // Split at the first colon only, so passwords may contain ":"
  const separator = credentials.indexOf(':');
  if (separator === -1) {
    return false;
  }
  const username = credentials.slice(0, separator);
  const password = credentials.slice(separator + 1);

  // Evaluate both comparisons so timing does not reveal which one failed
  const userOk = safeEqual(username, env.BASIC_AUTH_USER);
  const passOk = safeEqual(password, env.BASIC_AUTH_PASS);
  return userOk && passOk;
}

// Helper: API Key verification
function verifyApiKey(request, env) {
  // Refuse everything if the secret is not configured
  if (!env.API_SECRET) {
    return false;
  }
  const apiKey = request.headers.get('X-API-Key');
  return !!apiKey && safeEqual(apiKey, env.API_SECRET);
}

// Helper: Block cross-site form posts (CSRF). Browsers attach saved Basic Auth
// credentials to cross-site requests, so a POST to /short must come from this site.
function isSameOriginRequest(request) {
  const expectedOrigin = new URL(request.url).origin;
  const origin = request.headers.get('Origin');
  if (origin) {
    return origin === expectedOrigin;
  }
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite) {
    return fetchSite === 'same-origin' || fetchSite === 'none';
  }
  // No browser headers at all: a non-browser client (e.g. curl), which cannot be a CSRF victim
  return true;
}

// Helper: Require Basic Auth (returns 401 response if not authenticated)
function requireBasicAuth() {
  return new Response('Authentication required', {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="URL Shortener"'
    }
  });
}

// Supabase API helper
async function supabaseQuery(env, query, params = []) {
  const url = `${env.SUPABASE_URL}/rest/v1/rpc/${query}`;
  
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'apikey': env.SUPABASE_KEY,
      'Authorization': `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'return=representation'
    },
    body: JSON.stringify(params)
  });
  
  return response;
}

// Supabase REST API helpers
async function insertShortUrl(env, shortCode, originalUrl) {
  const url = `${env.SUPABASE_URL}/rest/v1/short_urls`;
  
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'apikey': env.SUPABASE_KEY,
      'Authorization': `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'return=representation'
    },
    body: JSON.stringify({
      short_code: shortCode,
      original_url: originalUrl
    })
  });
  
  return response;
}

async function getShortUrl(env, shortCode) {
  const url = `${env.SUPABASE_URL}/rest/v1/short_urls?short_code=eq.${encodeURIComponent(shortCode)}&select=*`;
  
  const response = await fetch(url, {
    headers: {
      'apikey': env.SUPABASE_KEY,
      'Authorization': `Bearer ${env.SUPABASE_KEY}`
    }
  });
  
  const data = await response.json();
  return data.length > 0 ? data[0] : null;
}

async function deleteShortUrl(env, shortCode) {
  const url = `${env.SUPABASE_URL}/rest/v1/short_urls?short_code=eq.${encodeURIComponent(shortCode)}`;
  
  const response = await fetch(url, {
    method: 'DELETE',
    headers: {
      'apikey': env.SUPABASE_KEY,
      'Authorization': `Bearer ${env.SUPABASE_KEY}`,
      'Prefer': 'return=representation'
    }
  });
  
  return response;
}

async function updateShortUrl(env, shortCode, originalUrl) {
  const url = `${env.SUPABASE_URL}/rest/v1/short_urls?short_code=eq.${encodeURIComponent(shortCode)}`;
  
  const response = await fetch(url, {
    method: 'PATCH',
    headers: {
      'apikey': env.SUPABASE_KEY,
      'Authorization': `Bearer ${env.SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'return=representation'
    },
    body: JSON.stringify({
      original_url: originalUrl
    })
  });
  
  return response;
}

// Route Handlers

function handleIndex() {
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>URL Shortener</title>
</head>
<body>
  <h1>Welcome To your stay.</h1>
  <p>Please message the host if you lost the link.</p>
</body>
</html>
  `;
  
  return htmlResponse(html);
}

async function handleShortUI(request, env) {
  // Verify basic auth
  if (!verifyBasicAuth(request, env)) {
    return requireBasicAuth();
  }
  
  // Handle POST request (form submission)
  if (request.method === 'POST') {
    if (!isSameOriginRequest(request)) {
      return new Response('Cross-site form submissions are not allowed.', { status: 403 });
    }

    const formData = await request.formData();
    const action = String(formData.get('action') || 'create').trim().toLowerCase();
    const origin = new URL(request.url).origin;
    
    try {
      if (action === 'delete') {
        const deleteCode = String(formData.get('delete_code') || '').trim();
        
        if (!deleteCode) {
          return new Response('Short code is required for delete.', { status: 400 });
        }
        
        const existing = await getShortUrl(env, deleteCode);
        if (!existing) {
          return new Response(`Short code "${deleteCode}" not found.`, { status: 404 });
        }
        
        const deleteResponse = await deleteShortUrl(env, deleteCode);
        if (!deleteResponse.ok) {
          const errorText = await deleteResponse.text();
          return new Response(`Error deleting short URL: ${errorText}`, { status: 400 });
        }
        
        const shortUrl = `${origin}/${encodeURIComponent(deleteCode)}`;
        const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Short URL Deleted</title>
</head>
<body>
  <h1>Short URL Deleted</h1>
  <p><strong>Deleted:</strong> ${escapeHtml(shortUrl)}</p>
  <p><a href="/short">Back to URL Manager</a></p>
</body>
</html>
        `;

        return htmlResponse(html);
      }
      
      if (action === 'update') {
        const updateCode = String(formData.get('update_code') || '').trim();
        const updatedUrl = String(formData.get('update_url') || '').trim();
        
        if (!updateCode || !updatedUrl) {
          return new Response('Short code and new URL are required for update.', { status: 400 });
        }

        const updateUrlError = validateDestinationUrl(updatedUrl);
        if (updateUrlError) {
          return new Response(updateUrlError, { status: 400 });
        }

        const existing = await getShortUrl(env, updateCode);
        if (!existing) {
          return new Response(`Short code "${updateCode}" not found.`, { status: 404 });
        }
        
        const updateResponse = await updateShortUrl(env, updateCode, updatedUrl);
        if (!updateResponse.ok) {
          const errorText = await updateResponse.text();
          return new Response(`Error updating short URL: ${errorText}`, { status: 400 });
        }
        
        const shortUrl = `${origin}/${encodeURIComponent(updateCode)}`;
        const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Short URL Updated</title>
</head>
<body>
  <h1>Short URL Updated</h1>
  <p><strong>Short URL:</strong> <a href="${escapeHtml(shortUrl)}">${escapeHtml(shortUrl)}</a></p>
  <p><strong>Previous URL:</strong> ${escapeHtml(existing.original_url)}</p>
  <p><strong>New URL:</strong> ${escapeHtml(updatedUrl)}</p>
  <p><a href="/short">Back to URL Manager</a></p>
</body>
</html>
        `;

        return htmlResponse(html);
      }
      
      if (action !== 'create') {
        return new Response('Invalid form action.', { status: 400 });
      }
      
      const originalUrl = String(formData.get('url') || '').trim();
      const customCode = String(formData.get('custom_code') || '').trim();
      
      const urlError = validateDestinationUrl(originalUrl);
      if (urlError) {
        return new Response(urlError, { status: 400 });
      }

      if (customCode) {
        const codeError = validateCustomCode(customCode);
        if (codeError) {
          return new Response(codeError, { status: 400 });
        }
      }

      // Use custom code or generate random one, with retry logic for random codes
      let shortCode = customCode || generateShortCode();
      const maxRetries = 5;
      let retries = 0;
      let createResponse;
      
      // Retry loop for random codes (not custom codes)
      while (retries < maxRetries) {
        createResponse = await insertShortUrl(env, shortCode, originalUrl);
        
        // Success
        if (createResponse.ok) {
          break;
        }
        
        // Check if it's a duplicate error
        const errorText = await createResponse.text();
        const isDuplicate = errorText.includes('duplicate') || errorText.includes('unique');
        
        // If custom code and duplicate, show error (don't retry)
        if (customCode && isDuplicate) {
          return new Response(`Error: Short code "${customCode}" already exists. Please choose a different code.`, { status: 400 });
        }
        
        // If random code and duplicate, retry with new code
        if (!customCode && isDuplicate && retries < maxRetries - 1) {
          shortCode = generateShortCode();
          retries++;
          continue;
        }
        
        // Other errors, or max retries reached
        return new Response(`Error creating short URL: ${errorText}`, { status: 400 });
      }
      
      const shortUrl = `${origin}/${shortCode}`;
      
      // Success page
      const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>URL Shortened</title>
</head>
<body>
  <h1>URL Shortened Successfully!</h1>
  <p>
    <strong>Short URL:</strong>
    <button data-url="${escapeHtml(shortUrl)}" onclick="navigator.clipboard.writeText(this.dataset.url); const btn = this; btn.innerText = 'Copied!'; setTimeout(() => btn.innerText = 'Copy', 2000);" style="margin-right: 8px; cursor: pointer;">Copy</button>
    <a href="${escapeHtml(shortUrl)}">${escapeHtml(shortUrl)}</a>
  </p>
  <p><strong>Original URL:</strong> ${escapeHtml(originalUrl)}</p>
  <p><a href="/short">Back to URL Manager</a></p>
</body>
</html>
      `;

      return htmlResponse(html);
      
    } catch (error) {
      return new Response(`Error: ${error.message}`, { status: 500 });
    }
  }
  
  // GET request - show form
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>URL Manager</title>
</head>
<body>
  <h1>URL Shortener Manager</h1>
  
  <h2>Create</h2>
  <form method="POST">
    <input type="hidden" name="action" value="create">
    <div>
      <label for="url">Original URL:</label><br>
      <input type="url" id="url" name="url" required size="50" placeholder="https://example.com">
    </div>
    <br>
    <div>
      <label for="custom_code">Custom Short Code (optional):</label><br>
      <input type="text" id="custom_code" name="custom_code" size="20" placeholder="Leave empty for random">
    </div>
    <br>
    <button type="submit">Shorten URL</button>
  </form>
  
  <hr>
  
  <h2>Update</h2>
  <form method="POST">
    <input type="hidden" name="action" value="update">
    <div>
      <label for="update_code">Short Code:</label><br>
      <input type="text" id="update_code" name="update_code" required size="20" placeholder="example: mylink">
    </div>
    <br>
    <div>
      <label for="update_url">New Original URL:</label><br>
      <input type="url" id="update_url" name="update_url" required size="50" placeholder="https://example.com/new-page">
    </div>
    <br>
    <button type="submit">Update URL</button>
  </form>
  
  <hr>
  
  <h2>Delete</h2>
  <form method="POST" onsubmit="return confirm('Delete this short URL?');">
    <input type="hidden" name="action" value="delete">
    <div>
      <label for="delete_code">Short Code:</label><br>
      <input type="text" id="delete_code" name="delete_code" required size="20" placeholder="example: mylink">
    </div>
    <br>
    <button type="submit">Delete URL</button>
  </form>
  
  <br>
  <p><a href="/api-docs">View API Documentation</a></p>
</body>
</html>
  `;
  
  return htmlResponse(html);
}

async function handleApiShort(request, env) {
  // Verify API key
  if (!verifyApiKey(request, env)) {
    return new Response(JSON.stringify({ error: 'Invalid API key' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  
  // POST - Create new short URL
  if (request.method === 'POST') {
    try {
      const body = await request.json();
      const { url: originalUrl, custom_code } = body;
      
      if (!originalUrl) {
        return new Response(JSON.stringify({ error: 'url is required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const urlError = typeof originalUrl === 'string' ? validateDestinationUrl(originalUrl.trim()) : 'url must be a string';
      if (urlError) {
        return new Response(JSON.stringify({ error: urlError }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      if (custom_code !== undefined && custom_code !== null && custom_code !== '') {
        const codeError = typeof custom_code === 'string' ? validateCustomCode(custom_code) : 'custom_code must be a string';
        if (codeError) {
          return new Response(JSON.stringify({ error: codeError }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' }
          });
        }
      }

      // Use custom code or generate random one, with retry logic for random codes
      let shortCode = custom_code || generateShortCode();
      const maxRetries = 5;
      let retries = 0;
      
      let response;
      
      // Retry loop for random codes (not custom codes)
      while (retries < maxRetries) {
        response = await insertShortUrl(env, shortCode, originalUrl.trim());
        
        // Success
        if (response.ok) {
          break;
        }
        
        // Check if it's a duplicate error
        const errorText = await response.text();
        const isDuplicate = errorText.includes('duplicate') || errorText.includes('unique');
        
        // If custom code and duplicate, show error (don't retry)
        if (custom_code && isDuplicate) {
          return new Response(JSON.stringify({ error: `Short code "${custom_code}" already exists. Please choose a different code.` }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        
        // If random code and duplicate, retry with new code
        if (!custom_code && isDuplicate && retries < maxRetries - 1) {
          shortCode = generateShortCode();
          retries++;
          continue;
        }
        
        // Other errors, or max retries reached
        return new Response(JSON.stringify({ error: `Failed to create short URL: ${errorText}` }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      const data = await response.json();
      const shortUrl = `${url.origin}/${shortCode}`;
      
      return new Response(JSON.stringify({
        success: true,
        short_code: shortCode,
        short_url: shortUrl,
        original_url: originalUrl
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
      
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }
  
  // GET - Get short URL info
  if (request.method === 'GET' && code) {
    try {
      const data = await getShortUrl(env, code);
      
      if (!data) {
        return new Response(JSON.stringify({ error: 'Short URL not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      return new Response(JSON.stringify(data), {
        headers: { 'Content-Type': 'application/json' }
      });
      
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }
  
  // DELETE - Delete short URL
  if (request.method === 'DELETE' && code) {
    try {
      const deleteResponse = await deleteShortUrl(env, code);

      if (!deleteResponse.ok) {
        const errorText = await deleteResponse.text();
        return new Response(JSON.stringify({ error: `Failed to delete short URL: ${errorText}` }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      // 'Prefer: return=representation' makes Supabase return the deleted rows
      const deleted = await deleteResponse.json();
      if (!Array.isArray(deleted) || deleted.length === 0) {
        return new Response(JSON.stringify({ error: 'Short URL not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      return new Response(JSON.stringify({ success: true, message: 'Short URL deleted' }), {
        headers: { 'Content-Type': 'application/json' }
      });
      
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }
  
  return new Response(JSON.stringify({ error: 'Invalid request' }), {
    status: 400,
    headers: { 'Content-Type': 'application/json' }
  });
}

// Append the incoming query string (e.g. "?r_c=HM123") to the destination,
// keeping any #fragment intact. The destination's own params always win:
// an incoming param whose name the destination already uses is dropped, so a
// visitor can add params but never override or duplicate the stored ones.
// Raw strings are joined so the original encoding is preserved.
function appendQuery(destination, search) {
  const dest = destination.trim();
  const extra = search.replace(/^\?/, '');
  if (!extra) return dest;

  const hashIndex = dest.indexOf('#');
  const base = hashIndex === -1 ? dest : dest.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : dest.slice(hashIndex);

  const queryIndex = base.indexOf('?');
  const path = queryIndex === -1 ? base : base.slice(0, queryIndex);
  const destPairs = queryIndex === -1 ? [] : base.slice(queryIndex + 1).split('&').filter(Boolean);

  const keyOf = (pair) => {
    const key = pair.split('=')[0].replace(/\+/g, ' ');
    try { return decodeURIComponent(key); } catch { return key; }
  };
  const destKeys = new Set(destPairs.map(keyOf));
  const newPairs = extra.split('&').filter((pair) => pair && !destKeys.has(keyOf(pair)));

  const pairs = [...destPairs, ...newPairs];
  return pairs.length ? `${path}?${pairs.join('&')}${hash}` : path + hash;
}

async function handleRedirect(request, env, shortCode) {
  try {
    const data = await getShortUrl(env, shortCode);
    
    if (!data) {
      return handle404();
    }
    
    // Redirect to original URL, carrying over any query string from the short link
    return Response.redirect(appendQuery(data.original_url, new URL(request.url).search), 302);
    
  } catch (error) {
    return new Response(`Error: ${error.message}`, { status: 500 });
  }
}

function handle404() {
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>404 - Not Found</title>
</head>
<body>
  <h1>404 - Not Found</h1>
  <p>The short URL you're looking for doesn't exist.</p>
  <p><a href="/">Go home</a></p>
</body>
</html>
  `;
  
  return htmlResponse(html, 404);
}

function handleApiDocs(request) {
  const origin = new URL(request.url).origin;
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>API Documentation</title>
</head>
<body>
  <h1>URL Shortener API Documentation</h1>
  <p><a href="/short">← Back to URL Shortener</a></p>
  
  <hr>
  
  <p>Use the API endpoint at <code>/api-short</code> to programmatically manage short URLs.</p>
  <p><strong>Authentication:</strong> All API requests require the <code>X-API-Key</code> header.</p>
  
  <h2>1. Create Short URL</h2>
  <p><strong>Endpoint:</strong> <code>POST ${origin}/api-short</code></p>
  <p><strong>Headers:</strong></p>
  <pre>X-API-Key: your-api-secret
Content-Type: application/json</pre>
  <p><strong>Request Body:</strong></p>
  <pre>{
  "url": "https://example.com/very/long/url",
  "custom_code": "mylink"  // optional, omit for random code
}</pre>
  <p><strong>Response (Success):</strong></p>
  <pre>{
  "success": true,
  "short_code": "mylink",
  "short_url": "${origin}/mylink",
  "original_url": "https://example.com/very/long/url"
}</pre>
  <p><strong>cURL Example:</strong></p>
  <pre>curl -X POST ${origin}/api-short \\
  -H "X-API-Key: your-api-secret" \\
  -H "Content-Type: application/json" \\
  -d '{"url": "https://example.com", "custom_code": "test"}'</pre>
  
  <h2>2. Get Short URL Info</h2>
  <p><strong>Endpoint:</strong> <code>GET ${origin}/api-short?code=SHORTCODE</code></p>
  <p><strong>Headers:</strong></p>
  <pre>X-API-Key: your-api-secret</pre>
  <p><strong>Response (Success):</strong></p>
  <pre>{
  "id": "uuid-here",
  "short_code": "mylink",
  "original_url": "https://example.com/very/long/url",
  "created_at": "2024-01-01T00:00:00Z"
}</pre>
  <p><strong>cURL Example:</strong></p>
  <pre>curl ${origin}/api-short?code=mylink \\
  -H "X-API-Key: your-api-secret"</pre>
  
  <h2>3. Delete Short URL</h2>
  <p><strong>Endpoint:</strong> <code>DELETE ${origin}/api-short?code=SHORTCODE</code></p>
  <p><strong>Headers:</strong></p>
  <pre>X-API-Key: your-api-secret</pre>
  <p><strong>Response (Success):</strong></p>
  <pre>{
  "success": true,
  "message": "Short URL deleted"
}</pre>
  <p><strong>cURL Example:</strong></p>
  <pre>curl -X DELETE ${origin}/api-short?code=mylink \\
  -H "X-API-Key: your-api-secret"</pre>
  
  <hr>
  
  <h2>Error Responses</h2>
  <p>All error responses follow this format:</p>
  <pre>{
  "error": "Error message description"
}</pre>
  <p><strong>Common HTTP Status Codes:</strong></p>
  <ul>
    <li><code>400</code> - Bad Request (missing required fields, duplicate short code)</li>
    <li><code>401</code> - Unauthorized (invalid or missing API key)</li>
    <li><code>404</code> - Not Found (short URL doesn't exist)</li>
    <li><code>500</code> - Internal Server Error</li>
  </ul>
</body>
</html>
  `;
  
  return htmlResponse(html);
}

// Main Worker
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    
    // Route handling
    if (path === '/') {
      return handleIndex();
    }
    
    if (path === '/short') {
      return handleShortUI(request, env);
    }
    
    if (path === '/api-short') {
      return handleApiShort(request, env);
    }
    
    if (path === '/api-docs') {
      return handleApiDocs(request);
    }
    
    // Short code redirect (any other path)
    // Decode the path so codes are looked up as stored (e.g. "%2D" -> "-")
    let shortCode;
    try {
      shortCode = decodeURIComponent(path.substring(1)); // Remove leading slash
    } catch {
      return handle404(); // Malformed percent-encoding
    }
    
    if (shortCode) {
      return handleRedirect(request, env, shortCode);
    }
    
    return handle404();
  }
};
