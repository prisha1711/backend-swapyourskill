const mongoose = require('mongoose');

// --- IMPORTANT: DATABASE CONNECTION ---
// Make sure this connection string is the SAME as in your server.js file.
const dbConnectionString = "mongodb+srv://prachidsangaonkar_137:Prachi123@cluster0.mts0dtb.mongodb.net/swapYourSkillDB?retryWrites=true&w=majority";

// --- SCHEMA and MODEL (must be defined again here) ---
const userSchema = new mongoose.Schema({
  name: String,
  skillsTeaching: [String],
  skillsLearning: [String]
});

const User = mongoose.model('User', userSchema);

// --- UPDATED SAMPLE DATA to match your new HTML ---
const sampleUsers = [
  {
    name: "Alex",
    skillsTeaching: ["Python Programming", "Digital Marketing"],
    skillsLearning: ["Guitar Basics"]
  },
  {
    name: "Brenda M.",
    skillsTeaching: ["Guitar Basics"],
    skillsLearning: ["Digital Marketing"]
  },
  {
    name: "Carlos R.",
    skillsTeaching: ["Spanish Conversation"],
    skillsLearning: ["Python Programming"]
  },
  {
    name: "Jasmine K.",
    skillsTeaching: ["Baking Sourdough"],
    skillsLearning: ["Python Programming"]
  }
];

// --- SEEDING FUNCTION ---
const seedDatabase = async () => {
  try {
    // Connect to the database
    await mongoose.connect(dbConnectionString, { useNewUrlParser: true, useUnifiedTopology: true });
    console.log("Successfully connected to MongoDB for seeding.");

    // Clear existing users to avoid duplicates
    await User.deleteMany({});
    console.log("Cleared existing users.");

    // Insert the new sample users
    await User.insertMany(sampleUsers);
    console.log("Successfully seeded the database with sample users!");

  } catch (error) {
    console.error("Error seeding the database:", error);
  } finally {
    // Disconnect from the database
    mongoose.connection.close();
    console.log("MongoDB connection closed.");
  }
};

// --- RUN THE SEED SCRIPT ---
seedDatabase();

