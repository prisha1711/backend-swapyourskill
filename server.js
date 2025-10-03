const express = require('express');
const mongoose = require('mongoose');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const http = require('http');
const socketIo = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

const dbConnectionString = "mongodb://prachidsangaonkar_137:Yogi986@ac-lqdtlch-shard-00-00.mts0dtb.mongodb.net:27017,ac-lqdtlch-shard-00-01.mts0dtb.mongodb.net:27017,ac-lqdtlch-shard-00-02.mts0dtb.mongodb.net:27017/?ssl=true&replicaSet=atlas-u3b85j-shard-0&authSource=admin&retryWrites=true&w=majority&appName=Cluster0";

app.use(express.static('Public')); 
app.use(express.urlencoded({ extended: true }));
app.set('view engine', 'ejs');

const sessionMiddleware = session({
    secret: 'a-very-secret-key-that-is-long-and-random',
    resave: false,
    saveUninitialized: true,
});
app.use(sessionMiddleware);

// Share session with socket.io
io.use((socket, next) => {
    sessionMiddleware(socket.request, {}, next);
});

// User Schema
const userSchema = new mongoose.Schema({
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    skillsTeaching: [String],
    skillsLearning: [String]
});
const User = mongoose.model('User', userSchema);

// Message Schema for storing chat history
const messageSchema = new mongoose.Schema({
    roomId: String,
    senderId: mongoose.Schema.Types.ObjectId,
    senderName: String,
    receiverId: mongoose.Schema.Types.ObjectId,
    message: String,
    timestamp: { type: Date, default: Date.now }
});
const Message = mongoose.model('Message', messageSchema);

mongoose.connect(dbConnectionString, {
    serverSelectionTimeoutMS: 60000,
    socketTimeoutMS: 45000,
    family: 4
})
    .then(() => {
        console.log("Successfully connected to MongoDB Atlas!");
        server.listen(3000, () => {
            console.log("Server is running on http://localhost:3000");
        });
    })
    .catch(err => {
        console.error("Connection error", err);
        process.exit();
    });

const requireLogin = (req, res, next) => {
    if (!req.session.userId) {
        return res.redirect('/login');
    }
    next();
};

// Socket.io connection handling
io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    socket.on('join_room', async (data) => {
        const { roomId, userId } = data;
        socket.join(roomId);
        
        // Load chat history
        const messages = await Message.find({ roomId }).sort({ timestamp: 1 }).limit(50);
        socket.emit('load_messages', messages);
    });

    socket.on('send_message', async (data) => {
        const { roomId, senderId, senderName, receiverId, message } = data;
        
        // Save message to database
        const newMessage = new Message({
            roomId,
            senderId,
            senderName,
            receiverId,
            message
        });
        await newMessage.save();

        // Broadcast to room
        io.to(roomId).emit('receive_message', {
            senderName,
            message,
            timestamp: newMessage.timestamp
        });
    });

    socket.on('disconnect', () => {
        console.log('User disconnected:', socket.id);
    });
});

// Routes
app.get('/', (req, res) => res.redirect('/login'));
app.get('/register', (req, res) => res.render('register', { error: null }));
app.post('/register', async (req, res) => {
    try {
        const { name, email, password } = req.body;
        const existingUser = await User.findOne({ email });
        if (existingUser) return res.render('register', { error: 'An account with this email already exists.' });
        
        const hashedPassword = await bcrypt.hash(password, 10);
        const user = new User({ name, email, password: hashedPassword });
        await user.save();
        res.redirect('/login');
    } catch (error) {
        res.render('register', { error: 'Something went wrong. Please try again.' });
    }
});

app.get('/login', (req, res) => res.render('login', { error: null }));
app.post('/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        const user = await User.findOne({ email });
        if (!user) return res.render('login', { error: 'Invalid email or password.' });

        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) return res.render('login', { error: 'Invalid email or password.' });

        req.session.userId = user._id;
        res.redirect('/dashboard');
    } catch (error) {
        res.render('login', { error: 'Something went wrong. Please try again.' });
    }
});

app.get('/dashboard', requireLogin, async (req, res) => {
    try {
        const user = await User.findById(req.session.userId);
        if (!user) return res.redirect('/login');
        const potentialSwaps = await User.find({
            _id: { $ne: user._id },
            skillsTeaching: { $in: user.skillsLearning }
        });
        res.render('dashboard', { 
            user, 
            swaps: potentialSwaps,
            msg: req.query.msg || ''
        });
    } catch (error) {
        res.send("Error loading dashboard.");
    }
});

// Chat route
app.get('/chat/:userId', requireLogin, async (req, res) => {
    try {
        const currentUser = await User.findById(req.session.userId);
        const otherUser = await User.findById(req.params.userId);
        
        if (!otherUser) {
            return res.redirect('/dashboard?msg=User not found');
        }

        // Create a unique room ID (sorted user IDs)
        const roomId = [currentUser._id, otherUser._id].sort().join('_');

        res.render('chat', {
            currentUser,
            otherUser,
            roomId
        });
    } catch (error) {
        res.redirect('/dashboard?msg=Error loading chat');
    }
});

app.post('/skills/teaching/add', requireLogin, async (req, res) => {
    try {
        const { skill } = req.body;
        const userId = req.session.userId;
        
        if (!skill || !skill.trim()) {
            return res.redirect('/dashboard?msg=Please enter a skill name.');
        }

        const user = await User.findById(userId);
        if (user.skillsTeaching.length >= 5) {
            return res.redirect('/dashboard?msg=Maximum 5 teaching skills allowed.');
        }

        await User.findByIdAndUpdate(userId, { 
            $addToSet: { skillsTeaching: skill.trim() } 
        });
        res.redirect('/dashboard?msg=Teaching skill added successfully!');
    } catch (error) {
        res.redirect('/dashboard?msg=Error adding teaching skill.');
    }
});

app.post('/skills/learning/add', requireLogin, async (req, res) => {
    try {
        const { skill } = req.body;
        const userId = req.session.userId;
        
        if (!skill || !skill.trim()) {
            return res.redirect('/dashboard?msg=Please enter a skill name.');
        }

        const user = await User.findById(userId);
        if (user.skillsLearning.length >= 5) {
            return res.redirect('/dashboard?msg=Maximum 5 learning skills allowed.');
        }

        await User.findByIdAndUpdate(userId, { 
            $addToSet: { skillsLearning: skill.trim() } 
        });
        res.redirect('/dashboard?msg=Learning skill added successfully!');
    } catch (error) {
        res.redirect('/dashboard?msg=Error adding learning skill.');
    }
});

app.post('/skills/teaching/remove', requireLogin, async (req, res) => {
    try {
        const { skill } = req.body;
        const userId = req.session.userId;
        
        if (!skill) {
            return res.redirect('/dashboard?msg=No skill selected to remove.');
        }

        await User.findByIdAndUpdate(userId, { 
            $pull: { skillsTeaching: skill } 
        });
        res.redirect('/dashboard?msg=Teaching skill removed successfully!');
    } catch (error) {
        res.redirect('/dashboard?msg=Error removing teaching skill.');
    }
});

app.post('/skills/learning/remove', requireLogin, async (req, res) => {
    try {
        const { skill } = req.body;
        const userId = req.session.userId;
        
        if (!skill) {
            return res.redirect('/dashboard?msg=No skill selected to remove.');
        }

        await User.findByIdAndUpdate(userId, { 
            $pull: { skillsLearning: skill } 
        });
        res.redirect('/dashboard?msg=Learning skill removed successfully!');
    } catch (error) {
        res.redirect('/dashboard?msg=Error removing learning skill.');
    }
});

app.get('/logout', (req, res) => {
    req.session.destroy(err => {
        if (err) {
            return res.redirect('/dashboard');
        }
        res.redirect('/login');
    });
});