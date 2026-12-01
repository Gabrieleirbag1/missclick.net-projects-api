const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');

const app = express();
const port = 3100;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
  console.error('SESSION_SECRET env var is missing or too short (min 32 chars). Refusing to start.');
  process.exit(1);
}

const SESSION_TTL_SECONDS = 12 * 60 * 60;
const SECRETS_PATH = path.join(__dirname, 'private', 'secrets', '.secrets.json');
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'https://missclick.net';
const GITHUB_USERNAME = 'Gabrieleirbag1';

const readSecrets = () => {
  try {
    return JSON.parse(fs.readFileSync(SECRETS_PATH, 'utf8'));
  } catch (error) {
    console.error('Could not read secrets file');
    return null;
  }
};

// Behind Apache on the same host: trust X-Forwarded-For only from loopback / docker bridge.
app.set('trust proxy', ['loopback', 'uniquelocal']);
app.disable('x-powered-by');

app.use(cors({ origin: ALLOWED_ORIGIN, credentials: true }));
app.use(express.json({ limit: '100kb' }));

// ---------------------------------------------------------------------------
// Sessions (HMAC-signed token in an HttpOnly cookie)
// ---------------------------------------------------------------------------

const b64url = (buf) => Buffer.from(buf).toString('base64url');

const hmac = (data) => crypto.createHmac('sha256', SESSION_SECRET).update(data).digest();

const signToken = (payload) => {
  const body = b64url(JSON.stringify(payload));
  return `${body}.${b64url(hmac(body))}`;
};

const verifyToken = (token) => {
  if (typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;

  const expected = hmac(body);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
};

const parseCookies = (header) => {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
};

const sessionCookie = (value, maxAge) =>
  `session=${value}; HttpOnly; Secure; SameSite=Strict; Path=/api; Max-Age=${maxAge}`;

const getSession = (req) => verifyToken(parseCookies(req.headers.cookie).session);

const requireAuth = (req, res, next) => {
  const session = getSession(req);
  if (!session) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  req.session = session;
  next();
};

// Constant-time string compare (hash first so lengths always match)
const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hb = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(ha, hb);
};

// Simple in-memory login rate limit: 5 failures / 15 min per IP
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const loginFailures = new Map();

const isRateLimited = (ip) => {
  const entry = loginFailures.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.first > LOGIN_WINDOW_MS) {
    loginFailures.delete(ip);
    return false;
  }
  return entry.count >= LOGIN_MAX_FAILURES;
};

const recordFailure = (ip) => {
  const entry = loginFailures.get(ip);
  if (!entry || Date.now() - entry.first > LOGIN_WINDOW_MS) {
    loginFailures.set(ip, { count: 1, first: Date.now() });
  } else {
    entry.count += 1;
  }
};

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of loginFailures) {
    if (now - entry.first > LOGIN_WINDOW_MS) loginFailures.delete(ip);
  }
}, LOGIN_WINDOW_MS).unref();

// ---------------------------------------------------------------------------
// Auth routes
// ---------------------------------------------------------------------------

app.post('/api/auth/login', (req, res) => {
  const ip = req.ip;
  if (isRateLimited(ip)) {
    return res.status(429).json({ success: false, message: 'Too many attempts, try again later' });
  }

  const secrets = readSecrets();
  if (!secrets || !secrets.username || !secrets.password) {
    return res.status(500).json({ success: false, message: 'Server error' });
  }

  const { username, password } = req.body || {};
  // Evaluate both to avoid short-circuit timing differences
  const userOk = safeEqual(username, secrets.username);
  const passOk = safeEqual(password, secrets.password);

  if (!(userOk && passOk)) {
    recordFailure(ip);
    console.warn(`Failed login attempt from ${ip}`);
    return res.status(401).json({ success: false, message: 'Invalid credentials' });
  }

  loginFailures.delete(ip);
  const token = signToken({
    sub: 'admin',
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
  });
  res.setHeader('Set-Cookie', sessionCookie(token, SESSION_TTL_SECONDS));
  res.json({ success: true });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', sessionCookie('', 0));
  res.json({ success: true });
});

app.get('/api/auth/me', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ authenticated: !!getSession(req) });
});

// ---------------------------------------------------------------------------
// GitHub stats (token never leaves the server)
// ---------------------------------------------------------------------------

const GITHUB_CACHE_MS = 60 * 60 * 1000;
const githubCache = { data: null, at: 0, pending: null };

const githubFetch = async (url) => {
  const secrets = readSecrets();
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'missclick-projects-api',
  };
  if (secrets && secrets.githubToken) {
    headers.Authorization = `token ${secrets.githubToken}`;
  }
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`GitHub API ${response.status} for ${url}`);
  }
  return response;
};

const githubJson = async (url) => (await githubFetch(url)).json();

const fetchGithubStats = async () => {
  const base = 'https://api.github.com';
  const user = GITHUB_USERNAME;

  const [profile, repos, followers, prs, issues] = await Promise.all([
    githubJson(`${base}/users/${user}`),
    githubJson(`${base}/users/${user}/repos?per_page=100`),
    githubJson(`${base}/users/${user}/followers?per_page=100`),
    githubJson(`${base}/search/issues?q=author:${user}+type:pr`),
    githubJson(`${base}/search/issues?q=author:${user}+type:issue`),
  ]);

  const stars = repos.reduce((total, repo) => total + (repo.stargazers_count || 0), 0);

  const commitCounts = await Promise.all(
    repos.map(async (repo) => {
      try {
        const response = await githubFetch(`${base}/repos/${user}/${repo.name}/commits?per_page=1`);
        const link = response.headers.get('link');
        if (link && link.includes('rel="last"')) {
          const match = link.match(/page=(\d+)>; rel="last"/);
          return match ? parseInt(match[1], 10) : 0;
        }
        const body = await response.json();
        return Array.isArray(body) ? body.length : 0;
      } catch {
        return 0; // e.g. empty repository (409)
      }
    })
  );

  return {
    profile: {
      public_repos: profile.public_repos,
      total_private_repos: profile.total_private_repos || 0,
    },
    stars,
    commits: commitCounts.reduce((a, b) => a + b, 0),
    pullRequests: prs.total_count,
    issues: issues.total_count,
    followers: followers.length,
  };
};

app.get('/api/github/stats', async (req, res) => {
  try {
    if (!githubCache.data || Date.now() - githubCache.at > GITHUB_CACHE_MS) {
      if (!githubCache.pending) {
        githubCache.pending = fetchGithubStats()
          .then((data) => {
            githubCache.data = data;
            githubCache.at = Date.now();
          })
          .finally(() => {
            githubCache.pending = null;
          });
      }
      await githubCache.pending;
    }
    res.json(githubCache.data);
  } catch (error) {
    console.error('Error fetching GitHub stats:', error.message);
    if (githubCache.data) return res.json(githubCache.data); // serve stale
    res.status(502).json({ error: 'Could not fetch GitHub stats' });
  }
});

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

const uploadsDir = path.join(__dirname, 'public/uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

const ALLOWED_IMAGE_TYPES = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + crypto.randomInt(1e9);
    cb(null, `${file.fieldname}-${uniqueSuffix}${ALLOWED_IMAGE_TYPES[file.mimetype]}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024, files: 2 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_IMAGE_TYPES[file.mimetype]) return cb(null, true);
    cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname));
  },
});

const projectUpload = (req, res, next) => {
  upload.fields([
    { name: 'gridImage', maxCount: 1 },
    { name: 'listImage', maxCount: 1 },
  ])(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: 'Invalid upload (images only: png, jpeg, webp, gif; max 5MB)' });
    }
    next();
  });
};

const deleteFile = async (filename) => {
  if (!filename) return;
  const safeName = path.basename(filename);
  const filePath = path.join(uploadsDir, safeName);
  try {
    await fs.promises.unlink(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`Error deleting file ${safeName}:`, error.message);
  }
};

const cleanupUploaded = async (req) => {
  if (!req.files) return;
  for (const files of Object.values(req.files)) {
    for (const f of files) await deleteFile(f.filename);
  }
};

app.use(
  '/api/projects/image',
  express.static(uploadsDir, {
    index: false,
    dotfiles: 'deny',
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; sandbox");
    },
  })
);

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

const mongoUri = process.env.MONGO_URI || 'mongodb://localhost:27017/projectsDB';
mongoose.connect(mongoUri);

const projectSchema = new mongoose.Schema({
  title: String,
  description: [String],
  imageUrl: { grid: String, list: String },
  link: String,
  date: String,
  tags: [String],
  technologies: [String],
});

const Project = mongoose.model('Project', projectSchema);

const asString = (v) => (typeof v === 'string' ? v : undefined);
const asStringArray = (v) =>
  Array.isArray(v) ? v.filter((x) => typeof x === 'string') : undefined;

// Only accept known fields from the client
const pickProjectFields = (body) => {
  let data = body || {};
  if (typeof data.projectData === 'string') {
    try {
      data = JSON.parse(data.projectData);
    } catch {
      data = {};
    }
  }
  const out = {
    title: asString(data.title),
    description: asStringArray(data.description),
    link: asString(data.link),
    date: asString(data.date),
    tags: asStringArray(data.tags),
    technologies: asStringArray(data.technologies),
  };
  Object.keys(out).forEach((k) => out[k] === undefined && delete out[k]);
  return out;
};

const validId = (req, res, next) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid project ID format' });
  }
  next();
};

const uploadedName = (req, field) =>
  req.files && req.files[field] ? req.files[field][0].filename : null;

app.get('/api/projects', async (req, res) => {
  try {
    res.json(await Project.find());
  } catch (error) {
    console.error('Error listing projects:', error.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------------------------------------------------------------------------
// Export: zip archive with projects.json + images/ (import with insert.py)
// ---------------------------------------------------------------------------

const crc32 = zlib.crc32 || (() => {
  const table = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  return (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
})();

/** Build a zip archive in memory. entries: [{ name, data: Buffer }] */
const buildZip = (entries) => {
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    // Images are already compressed: store them; deflate everything else.
    const deflated = /\.(png|jpe?g|webp|gif)$/i.test(name) ? null : zlib.deflateRawSync(data);
    const useDeflate = deflated && deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }

  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, ...centrals, end]);
};

app.get('/api/projects/export', requireAuth, async (req, res) => {
  try {
    const projects = await Project.find().lean();
    const entries = [];
    const added = new Set();

    const addImage = async (filename) => {
      if (!filename) return '';
      const safeName = path.basename(filename);
      const zipPath = `images/${safeName}`;
      if (added.has(zipPath)) return zipPath;
      try {
        const data = await fs.promises.readFile(path.join(uploadsDir, safeName));
        entries.push({ name: zipPath, data });
        added.add(zipPath);
        return zipPath;
      } catch {
        console.warn(`Export: image missing on disk: ${safeName}`);
        return '';
      }
    };

    const exported = [];
    for (const p of projects) {
      exported.push({
        title: p.title,
        description: p.description,
        link: p.link,
        date: p.date,
        tags: p.tags,
        technologies: p.technologies,
        imageUrl: {
          grid: await addImage(p.imageUrl && p.imageUrl.grid),
          list: await addImage(p.imageUrl && p.imageUrl.list),
        },
      });
    }

    entries.unshift({
      name: 'projects.json',
      data: Buffer.from(JSON.stringify(exported, null, 2), 'utf8'),
    });

    const zip = buildZip(entries);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="projects-${stamp}.zip"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(zip);
  } catch (error) {
    console.error('Error exporting projects:', error.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/projects/:id', validId, async (req, res) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    res.json(project);
  } catch (error) {
    console.error('Error getting project:', error.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/projects', requireAuth, projectUpload, async (req, res) => {
  try {
    const projectData = pickProjectFields(req.body);
    projectData.imageUrl = {
      grid: uploadedName(req, 'gridImage') || '',
      list: uploadedName(req, 'listImage') || '',
    };

    const newProject = await new Project(projectData).save();
    res.json(newProject);
  } catch (error) {
    console.error('Error saving project:', error.message);
    await cleanupUploaded(req);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.put('/api/projects/:id', requireAuth, validId, projectUpload, async (req, res) => {
  try {
    const existingProject = await Project.findById(req.params.id);
    if (!existingProject) {
      await cleanupUploaded(req);
      return res.status(404).json({ error: 'Project not found' });
    }

    const newGrid = uploadedName(req, 'gridImage');
    const newList = uploadedName(req, 'listImage');

    if (newGrid && existingProject.imageUrl.grid) await deleteFile(existingProject.imageUrl.grid);
    if (newList && existingProject.imageUrl.list) await deleteFile(existingProject.imageUrl.list);

    const projectData = pickProjectFields(req.body);
    projectData.imageUrl = {
      grid: newGrid || existingProject.imageUrl.grid,
      list: newList || existingProject.imageUrl.list,
    };

    const updatedProject = await Project.findByIdAndUpdate(req.params.id, projectData, { new: true });
    res.json(updatedProject);
  } catch (error) {
    console.error('Error updating project:', error.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.delete('/api/projects/:id', requireAuth, validId, async (req, res) => {
  try {
    const deletedProject = await Project.findByIdAndDelete(req.params.id);
    if (!deletedProject) return res.status(404).json({ error: 'Project not found' });

    await deleteFile(deletedProject.imageUrl.grid);
    await deleteFile(deletedProject.imageUrl.list);

    res.json(deletedProject);
  } catch (error) {
    console.error('Error deleting project:', error.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
