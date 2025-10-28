// ----------------- Imports -----------------
const express = require('express');
const mongoose = require('mongoose');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const http = require('http');
const { Server } = require('socket.io');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const validator = require('validator');
const winston = require('winston');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
require("dotenv").config();

// ----------------- Winston Logger Setup -----------------
const logger = winston.createLogger({
    level: 'info',
    format: winston.format.combine(
        winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
        winston.format.errors({ stack: true }),
        winston.format.splat(),
        winston.format.json()
    ),
    defaultMeta: { service: 'skill-swap-app' },
    transports: [
        new winston.transports.File({ filename: 'error.log', level: 'error' }),
        new winston.transports.File({ filename: 'combined.log' }),
        new winston.transports.Console({
            format: winston.format.combine(
                winston.format.colorize(),
                winston.format.simple()
            )
        })
    ]
});

// ----------------- App Setup -----------------
const app = express();
const server = http.createServer(app);
const io = new Server(server);

// ----------------- Security Middleware -----------------
app.use(helmet({ contentSecurityPolicy: false }));

// ----------------- Create uploads directory -----------------
if (!fs.existsSync('./uploads')) {
    fs.mkdirSync('./uploads');
    logger.info('Created uploads directory');
}

// ----------------- Multer Configuration -----------------
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, './uploads/'),
    filename: (req, file, cb) => {
        const uniqueName = Date.now() + '-' + Math.round(Math.random() * 1E9) + path.extname(file.originalname);
        cb(null, uniqueName);
    }
});

const upload = multer({
    storage: storage,
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowedTypes = /jpeg|jpg|png|gif|pdf|doc|docx|txt|zip|rar/;
        const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
        const mimetype = allowedTypes.test(file.mimetype);
        if (extname && mimetype) {
            return cb(null, true);
        } else {
            cb(new Error('Only images, PDFs, documents, and archives are allowed'));
        }
    }
});

// ----------------- MongoDB Connection -----------------
const dbConnectionString = process.env.MONGODB_URI;

// ----------------- Middleware -----------------
app.use(express.static('Public'));
app.use('/uploads', express.static('uploads'));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.set('view engine', 'ejs');

const sessionMiddleware = session({
    secret: process.env.SESSION_SECRET || 'fallback-secret-change-in-production',
    resave: false,
    saveUninitialized: false,
    cookie: {
        secure: process.env.NODE_ENV === 'production',
        httpOnly: true,
        maxAge: 24 * 60 * 60 * 1000
    }
});
app.use(sessionMiddleware);

io.use((socket, next) => {
    sessionMiddleware(socket.request, {}, next);
});

// ----------------- Rate Limiters -----------------
const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    message: 'Too many requests, please try again later.',
    handler: (req, res) => {
        logger.warn('Rate limit exceeded', { ip: req.ip, path: req.path });
        res.status(429).send('Too many requests, please try again later.');
    }
});

const aiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: 'Too many AI requests, please try again later.',
    handler: (req, res) => {
        logger.warn('AI rate limit exceeded', { ip: req.ip, userId: req.session.userId });
        res.status(429).json({ error: 'Too many AI requests, please try again later.' });
    }
});

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: 'Too many login attempts, please try again later.',
    handler: (req, res) => {
        logger.warn('Auth rate limit exceeded', { ip: req.ip, email: req.body.email });
        res.render('login', { error: 'Too many login attempts, please try again later.' });
    }
});

app.use(generalLimiter);

// ----------------- Input Sanitization Helper -----------------
const sanitizeInput = (input) => {
    if (!input) return '';
    return validator.escape(input.trim());
};

const isValidSkillName = (skill) => {
    if (!skill || skill.length > 50) return false;
    return /^[a-zA-Z0-9\s\-\.#\+]+$/.test(skill);
};

// ----------------- Mongo Schemas -----------------
const userSchema = new mongoose.Schema({
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    bio: { type: String, maxlength: 500, default: '' },
    skillsTeaching: [String],
    skillsLearning: [String],
    createdAt: { type: Date, default: Date.now }
});
const User = mongoose.model('User', userSchema);

const messageSchema = new mongoose.Schema({
    roomId: String,
    senderId: mongoose.Schema.Types.ObjectId,
    senderName: String,
    receiverId: mongoose.Schema.Types.ObjectId,
    message: String,
    fileUrl: String,
    fileName: String,
    fileSize: Number,
    read: { type: Boolean, default: false },
    timestamp: { type: Date, default: Date.now }
});
const Message = mongoose.model('Message', messageSchema);

// ----------------- Gemini AI Setup -----------------
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// ----------------- Auth Middleware -----------------
const requireLogin = (req, res, next) => {
    if (!req.session.userId) {
        logger.warn('Unauthorized access attempt', { path: req.path, ip: req.ip });
        return res.redirect('/login');
    }
    next();
};

// ----------------- Socket.io -----------------
io.on('connection', (socket) => {
    logger.info('User connected', { socketId: socket.id });

    socket.on('join_room', async (data) => {
        try {
            const { roomId, userId } = data;
            const [user1Id, user2Id] = roomId.split('_');
            if (userId.toString() !== user1Id && userId.toString() !== user2Id) {
                logger.warn('Unauthorized room access', { userId, roomId });
                return socket.emit('error', 'Unauthorized');
            }
            socket.join(roomId);
            await Message.updateMany(
                { roomId, receiverId: new mongoose.Types.ObjectId(userId), read: false },
                { $set: { read: true } }
            );
            const messages = await Message.find({ roomId }).sort({ timestamp: 1 }).limit(50);
            socket.emit('load_messages', messages);
        } catch (error) {
            logger.error('Join room error', { error: error.message });
            socket.emit('error', 'Failed to join room');
        }
    });

    socket.on('send_message', async (data) => {
        try {
            const { roomId, senderId, senderName, receiverId, message, fileUrl, fileName, fileSize } = data;
            const [user1Id, user2Id] = roomId.split('_');
            if (senderId.toString() !== user1Id && senderId.toString() !== user2Id) {
                return socket.emit('error', 'Unauthorized');
            }
            const sanitizedMessage = message ? sanitizeInput(message) : '';
            if (sanitizedMessage.length > 1000) {
                return socket.emit('error', 'Invalid message');
            }
            const newMessage = new Message({
                roomId,
                senderId: new mongoose.Types.ObjectId(senderId),
                senderName: sanitizeInput(senderName),
                receiverId: new mongoose.Types.ObjectId(receiverId),
                message: sanitizedMessage,
                fileUrl: fileUrl || null,
                fileName: fileName || null,
                fileSize: fileSize || null,
                read: false
            });
            await newMessage.save();
            io.to(roomId).emit('receive_message', {
                senderName: sanitizeInput(senderName),
                message: sanitizedMessage,
                timestamp: newMessage.timestamp,
                fileUrl, fileName, fileSize
            });
        } catch (error) {
            logger.error('Send message error', { error: error.message });
            socket.emit('error', 'Failed to send message');
        }
    });

    socket.on('disconnect', () => {
        logger.info('User disconnected', { socketId: socket.id });
    });
});

// ----------------- Routes -----------------
app.get('/', (req, res) => {
    if (req.session.userId) return res.redirect('/dashboard');
    res.render('index');
});

app.get('/about', (req, res) => {
    try {
        logger.info('About page accessed');
        res.render('about');
    } catch (error) {
        logger.error('About page error', { error: error.message, stack: error.stack });
        res.status(500).send(`Error loading about page: ${error.message}`);
    }
});

app.get('/register', (req, res) => res.render('register', { error: null }));

app.post('/register', authLimiter, async (req, res) => {
    try {
        const { name, email, password } = req.body;
        if (!name || !email || !password) {
            return res.render('register', { error: 'All fields are required.' });
        }
        if (!validator.isEmail(email)) {
            return res.render('register', { error: 'Invalid email address.' });
        }
        if (password.length < 8) {
            return res.render('register', { error: 'Password must be at least 8 characters long.' });
        }
        const existingUser = await User.findOne({ email: email.toLowerCase() });
        if (existingUser) {
            return res.render('register', { error: 'Email already exists.' });
        }
        const hashedPassword = await bcrypt.hash(password, 12);
        const user = new User({ 
            name: sanitizeInput(name), 
            email: email.toLowerCase(), 
            password: hashedPassword 
        });
        await user.save();
        logger.info('New user registered', { email: user.email });
        res.redirect('/login');
    } catch (error) {
        logger.error('Registration error', { error: error.message });
        res.render('register', { error: 'Registration failed.' });
    }
});

app.get('/login', (req, res) => res.render('login', { error: null }));

app.post('/login', authLimiter, async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) {
            return res.render('login', { error: 'Email and password required.' });
        }
        const user = await User.findOne({ email: email.toLowerCase() });
        if (!user) {
            return res.render('login', { error: 'Invalid credentials.' });
        }
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            return res.render('login', { error: 'Invalid credentials.' });
        }
        req.session.userId = user._id;
        logger.info('User logged in', { userId: user._id });
        res.redirect('/dashboard');
    } catch (error) {
        logger.error('Login error', { error: error.message });
        res.render('login', { error: 'Login failed.' });
    }
});

app.get('/dashboard', requireLogin, async (req, res) => {
    try {
        const user = await User.findById(req.session.userId);
        if (!user) return res.redirect('/login');

        const potentialSwaps = await User.find({
            _id: { $ne: user._id },
            skillsTeaching: { $in: user.skillsLearning }
        }).limit(10);

        const unreadCount = await Message.countDocuments({
            receiverId: user._id,
            read: false
        });

        res.render('dashboard', { 
            user, 
            swaps: potentialSwaps,
            msg: req.query.msg || '',
            unreadCount
        });
    } catch (error) {
        logger.error('Dashboard error', { error: error.message, userId: req.session.userId });
        res.status(500).send("Error loading dashboard");
    }
});

// ----------------- Profile Routes -----------------
app.get('/profile/edit', requireLogin, async (req, res) => {
    try {
        const user = await User.findById(req.session.userId);
        if (!user) return res.redirect('/login');

        const unreadCount = await Message.countDocuments({
            receiverId: user._id,
            read: false
        });

        res.render('edit-profile', { 
            user, unreadCount,
            msg: req.query.msg || null,
            error: false
        });
    } catch (error) {
        logger.error('Edit profile error', { error: error.message });
        res.redirect('/dashboard?msg=Error loading edit page');
    }
});

app.post('/profile/update', requireLogin, async (req, res) => {
    try {
        const { name, bio } = req.body;
        const userId = req.session.userId;

        if (!name || name.trim().length === 0) {
            return res.redirect('/profile/edit?msg=Name cannot be empty');
        }
        if (name.trim().length > 100) {
            return res.redirect('/profile/edit?msg=Name is too long');
        }
        if (bio && bio.length > 500) {
            return res.redirect('/profile/edit?msg=Bio is too long');
        }

        await User.findByIdAndUpdate(userId, {
            name: sanitizeInput(name),
            bio: bio ? sanitizeInput(bio) : ''
        });

        logger.info('Profile updated', { userId });
        res.redirect(`/profile/${userId}`);
    } catch (error) {
        logger.error('Profile update error', { error: error.message });
        res.redirect('/profile/edit?msg=Error updating profile');
    }
});

app.get('/profile/:userId', requireLogin, async (req, res) => {
    try {
        const currentUser = await User.findById(req.session.userId);
        if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
            return res.redirect('/dashboard?msg=Invalid user');
        }
        const profileUser = await User.findById(req.params.userId);
        if (!profileUser) {
            return res.redirect('/dashboard?msg=User not found');
        }

        const isOwnProfile = currentUser._id.toString() === profileUser._id.toString();
        const unreadCount = await Message.countDocuments({
            receiverId: currentUser._id,
            read: false
        });

        res.render('profile', { currentUser, profileUser, isOwnProfile, unreadCount });
    } catch (error) {
        logger.error('Profile view error', { error: error.message });
        res.redirect('/dashboard?msg=Error loading profile');
    }
});

app.get('/users/browse', requireLogin, async (req, res) => {
    try {
        const currentUser = await User.findById(req.session.userId);
        const users = await User.find({ _id: { $ne: currentUser._id } }).limit(50);
        const unreadCount = await Message.countDocuments({
            receiverId: currentUser._id,
            read: false
        });
        res.render('browse-users', { currentUser, users, unreadCount });
    } catch (error) {
        logger.error('Browse users error', { error: error.message });
        res.redirect('/dashboard?msg=Error loading users');
    }
});

// ----------------- Messages -----------------
app.get('/messages', requireLogin, async (req, res) => {
    try {
        const user = await User.findById(req.session.userId);
        const messages = await Message.aggregate([
            { $match: { $or: [{ senderId: user._id }, { receiverId: user._id }] }},
            { $sort: { timestamp: -1 }},
            { $group: {
                _id: '$roomId',
                lastMessage: { $first: '$message' },
                lastTimestamp: { $first: '$timestamp' },
                otherUserId: { $first: { $cond: [{ $eq: ['$senderId', user._id] }, '$receiverId', '$senderId'] }},
                otherUserName: { $first: '$senderName' },
                unreadCount: { $sum: { $cond: [{ $and: [{ $eq: ['$receiverId', user._id] }, { $eq: ['$read', false] }]}, 1, 0] }}
            }},
            { $sort: { lastTimestamp: -1 }}
        ]);

        const conversations = await Promise.all(messages.map(async (msg) => {
            const otherUser = await User.findById(msg.otherUserId);
            return { ...msg, otherUser };
        }));

        const unreadCount = await Message.countDocuments({ receiverId: user._id, read: false });
        res.render('messages', { user, conversations, unreadCount });
    } catch (error) {
        logger.error('Messages error', { error: error.message });
        res.redirect('/dashboard?msg=Error loading messages');
    }
});

app.get('/chat/:userId', requireLogin, async (req, res) => {
    try {
        const currentUser = await User.findById(req.session.userId);
        if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
            return res.redirect('/dashboard?msg=Invalid user');
        }
        const otherUser = await User.findById(req.params.userId);
        if (!otherUser) return res.redirect('/dashboard?msg=User not found');

        const roomId = [currentUser._id, otherUser._id].sort().join('_');
        const unreadCount = await Message.countDocuments({ receiverId: currentUser._id, read: false });
        res.render('chat', { currentUser, otherUser, roomId, unreadCount });
    } catch (error) {
        logger.error('Chat error', { error: error.message });
        res.redirect('/dashboard?msg=Error loading chat');
    }
});

app.post('/upload-file', requireLogin, upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No file uploaded' });
        }
        res.json({
            success: true,
            filename: req.file.filename,
            originalName: req.file.originalname,
            size: req.file.size,
            path: `/uploads/${req.file.filename}`
        });
    } catch (error) {
        logger.error('File upload error', { error: error.message });
        res.status(500).json({ error: 'File upload failed' });
    }
});

// ----------------- Skills Routes -----------------
app.post('/skills/teaching/add', requireLogin, async (req, res) => {
    try {
        const { skill } = req.body;
        const userId = req.session.userId;

        if (!skill || !skill.trim()) {
            return res.redirect('/dashboard?msg=Please enter a skill name');
        }
        const trimmedSkill = skill.trim();
        if (!isValidSkillName(trimmedSkill)) {
            return res.redirect('/dashboard?msg=Invalid skill name');
        }
        const user = await User.findById(userId);
        if (user.skillsTeaching.length >= 5) {
            return res.redirect('/dashboard?msg=Max 5 teaching skills allowed');
        }
        await User.findByIdAndUpdate(userId, { $addToSet: { skillsTeaching: trimmedSkill } });
        res.redirect('/dashboard?msg=Teaching skill added');
    } catch (error) {
        logger.error('Add teaching skill error', { error: error.message });
        res.redirect('/dashboard?msg=Error adding skill');
    }
});

app.post('/skills/learning/add', requireLogin, async (req, res) => {
    try {
        const { skill } = req.body;
        const userId = req.session.userId;

        if (!skill || !skill.trim()) {
            return res.redirect('/dashboard?msg=Please enter a skill name');
        }
        const trimmedSkill = skill.trim();
        if (!isValidSkillName(trimmedSkill)) {
            return res.redirect('/dashboard?msg=Invalid skill name');
        }
        const user = await User.findById(userId);
        if (user.skillsLearning.length >= 5) {
            return res.redirect('/dashboard?msg=Max 5 learning skills allowed');
        }
        await User.findByIdAndUpdate(userId, { $addToSet: { skillsLearning: trimmedSkill } });
        res.redirect('/dashboard?msg=Learning skill added');
    } catch (error) {
        logger.error('Add learning skill error', { error: error.message });
        res.redirect('/dashboard?msg=Error adding skill');
    }
});

app.post('/skills/teaching/remove', requireLogin, async (req, res) => {
    try {
        const { skill } = req.body;
        if (!skill) return res.redirect('/dashboard?msg=No skill selected');
        await User.findByIdAndUpdate(req.session.userId, { $pull: { skillsTeaching: skill } });
        res.redirect('/dashboard?msg=Teaching skill removed');
    } catch (error) {
        logger.error('Remove teaching skill error', { error: error.message });
        res.redirect('/dashboard?msg=Error removing skill');
    }
});

app.post('/skills/learning/remove', requireLogin, async (req, res) => {
    try {
        const { skill } = req.body;
        if (!skill) return res.redirect('/dashboard?msg=No skill selected');
        await User.findByIdAndUpdate(req.session.userId, { $pull: { skillsLearning: skill } });
        res.redirect('/dashboard?msg=Learning skill removed');
    } catch (error) {
        logger.error('Remove learning skill error', { error: error.message });
        res.redirect('/dashboard?msg=Error removing skill');
    }
});

// ----------------- SEARCH ROUTE -----------------
app.get('/search/skills', requireLogin, async (req, res) => {
    try {
        const { query } = req.query;
        const currentUserId = req.session.userId;
        
        if (!query || query.trim() === '') {
            return res.json({ users: [], count: 0, message: 'Please enter a skill' });
        }

        const sanitizedQuery = sanitizeInput(query);
        if (sanitizedQuery.length > 50) {
            return res.status(400).json({ error: 'Query too long' });
        }

        const users = await User.find({
            _id: { $ne: currentUserId },
            $or: [
                { skillsTeaching: { $regex: new RegExp(sanitizedQuery, 'i') } },
                { skillsLearning: { $regex: new RegExp(sanitizedQuery, 'i') } }
            ]
        })
        .select('name skillsTeaching skillsLearning')
        .limit(20);

        res.json({ users, count: users.length, query: sanitizedQuery });
    } catch (error) {
        logger.error('Search error', { error: error.message });
        res.status(500).json({ error: 'Search failed' });
    }
});

app.get('/logout', (req, res) => {
    req.session.destroy(err => {
        if (err) return res.redirect('/dashboard');
        res.redirect('/login');
    });
});

// ----------------- Gemini AI -----------------
app.post("/ai/gemini", requireLogin, aiLimiter, async (req, res) => {
    try {
        const { prompt } = req.body;
        if (!prompt || prompt.trim() === "") {
            return res.status(400).json({ error: "Prompt required" });
        }
        const sanitizedPrompt = sanitizeInput(prompt);
        if (sanitizedPrompt.length > 500) {
            return res.status(400).json({ error: "Prompt too long" });
        }
        const model = genAI.getGenerativeModel({ model: "gemini-pro" });
        const result = await model.generateContent(sanitizedPrompt);
        const text = result.response.text();
        res.json({ reply: text });
    } catch (err) {
        logger.error("Gemini Error", { error: err.message });
        res.json({ reply: "⚠️ AI unavailable" });
    }
});

// ----------------- 404 Handler -----------------
app.use((req, res) => {
    logger.warn('404 Not Found', { path: req.path, ip: req.ip });
    res.status(404).send('Page not found');
});

// ----------------- Error Handler -----------------
app.use((err, req, res, next) => {
    logger.error('Server error', { 
        error: err.message, 
        stack: err.stack,
        path: req.path,
        method: req.method
    });
    res.status(500).send(`Something went wrong! Error: ${err.message}`);
});

// ----------------- DB Connection & Start Server -----------------
mongoose.connect(dbConnectionString, {
    serverSelectionTimeoutMS: 60000,
    socketTimeoutMS: 45000,
    family: 4
})
.then(() => {
    logger.info("✅ Connected to MongoDB");
    server.listen(3000, () => {
        logger.info("🚀 Server running on http://localhost:3000");
    });
})
.catch(err => {
    logger.error("❌ MongoDB error", { error: err.message });
    process.exit(1);
});