const express = require("express");
const dotenv = require("dotenv");
const cors = require("cors");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");

// Load environment variables BEFORE anything else
dotenv.config({ path: '.env' });

// Debug: Check if environment variables are loaded
console.log("🔍 Environment Check:");
console.log("  - STRIPE_SECRET_KEY:", process.env.STRIPE_SECRET_KEY ? "✓ Present" : "✗ Missing");
console.log("  - NEXT_PUBLIC_BASE_URL:", process.env.NEXT_PUBLIC_BASE_URL || "Not set");
console.log("  - PORT:", process.env.PORT || 8000);
console.log("  - MONGODB_URI:", process.env.MONGODB_URI ? "✓ Present" : "✗ Missing");

const uri = process.env.MONGODB_URI;

const app = express();
const PORT = process.env.PORT || 8000;

// Middleware order
app.use(express.json());
app.use(cors({
  origin: process.env.CLIENT_URL || 'http://localhost:3000',
  credentials: true
}));

// Initialize Stripe with proper error handling
let stripe = null;
try {
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
  if (stripeSecretKey && stripeSecretKey.startsWith('sk_')) {
    stripe = require("stripe")(stripeSecretKey);
    console.log("✅ Stripe initialized successfully");
  } else {
    console.error("❌ Invalid STRIPE_SECRET_KEY format or missing");
  }
} catch (error) {
  console.error("❌ Failed to initialize Stripe:", error.message);
}

const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function run() {
  try {
    await client.connect();
    await client.db("admin").command({ ping: 1 });
    console.log("✅ Connected to MongoDB!");

    const db = client.db("ghurni");
    const usersCollection = db.collection("user");
    const transactionsCollection = db.collection("transactions");
    const sessionCollection = db.collection("session");
    const lessonsCollection = db.collection("lessons");
    const favoritesCollection = db.collection("favorites");
    const commentsCollection = db.collection("lessonComments");
    const lessonReportsCollection = db.collection("lessonReports");
    const ticketsCollection = db.collection("tickets");
    const bookingsCollection = db.collection("bookings");

    const verifyToken = async (req, res, next) => {
      const authHeader = req.headers?.authorization;
      if (!authHeader)
        return res.status(401).send({ message: "unauthorized access" });

      const token = authHeader.split(" ")[1];
      if (!token) return res.status(401).send({ message: "unauthorized access" });

      const session = await sessionCollection.findOne({ token });
      if (!session)
        return res.status(401).send({ message: "unauthorized access" });

      const user = await usersCollection.findOne({ _id: session.userId });
      if (!user) return res.status(401).send({ message: "unauthorized access" });

      req.user = user;
      next();
    };

    const verifyAdmin = (req, res, next) => {
      if (req.user?.role !== "admin")
        return res.status(403).send({ message: "forbidden" });
      next();
    };

    const getUserFromToken = async (req) => {
      const authHeader = req.headers.authorization;
      if (!authHeader) return null;

      const token = authHeader.split(" ")[1];
      if (!token) return null;

      const session = await sessionCollection.findOne({ token });
      if (!session) return null;

      const user = await usersCollection.findOne({ _id: session.userId });
      return user || null;
    };

    // ===== SESSION UPDATE FUNCTION =====
    async function updateUserSessions(userId, updateData) {
      try {
        // Get the user from database
        const user = await usersCollection.findOne({ _id: userId });
        if (!user) return null;

        // Update all sessions for this user with new premium status
        const result = await sessionCollection.updateMany(
          { userId: userId },
          { 
            $set: { 
              'user.isPremium': updateData.isPremium || true,
              'user.premiumActivatedAt': updateData.premiumActivatedAt || new Date(),
              updatedAt: new Date()
            } 
          }
        );
        
        console.log(`✅ Updated ${result.modifiedCount} sessions for user ${user.email}`);
        return user;
      } catch (error) {
        console.error('❌ Failed to update user sessions:', error);
        return null;
      }
    }

    const PREMIUM_FIELDS = ["description"];

    const stripPremiumFields = (lesson) => {
      const copy = { ...lesson };
      for (const field of PREMIUM_FIELDS) {
        delete copy[field];
      }
      return copy;
    };

    // ===== TEST STRIPE ENDPOINT =====
    app.get("/api/test-stripe", async (req, res) => {
      try {
        if (!stripe) {
          return res.status(500).json({ 
            configured: false, 
            message: "Stripe not configured",
            details: {
              keyExists: !!process.env.STRIPE_SECRET_KEY,
              keyFormat: process.env.STRIPE_SECRET_KEY?.startsWith('sk_')
            }
          });
        }
        
        // Test Stripe API connection
        const balance = await stripe.balance.retrieve();
        res.json({ 
          configured: true, 
          message: "Stripe is configured and working",
          balance: {
            available: balance.available,
            pending: balance.pending
          }
        });
      } catch (error) {
        res.status(500).json({ 
          configured: false, 
          error: error.message 
        });
      }
    });

    // ===== STRIPE PAYMENT ENDPOINTS =====

    // POST /create-checkout-session
    app.post("/create-checkout-session", async (req, res) => {
      try {
        console.log("📦 Creating checkout session...");
        
        // Check if Stripe is initialized
        if (!stripe) {
          console.error("❌ Stripe not initialized");
          return res.status(500).json({ 
            error: "Payment system is not configured. Please contact support." 
          });
        }

        const { userId, userEmail, userName } = req.body;

        if (!userId || !userEmail) {
          return res.status(400).json({ error: "Missing user information" });
        }

        // Get base URL from environment
        const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3000';
        
        console.log(`👤 Creating session for user: ${userEmail}`);
        console.log(`🔗 Success URL: ${baseUrl}/payment/success`);
        console.log(`🔗 Cancel URL: ${baseUrl}/payment/cancel`);

        const session = await stripe.checkout.sessions.create({
          payment_method_types: ["card"],
          line_items: [
            {
              price_data: {
                currency: "bdt",
                product_data: {
                  name: "Ghurni Premium Membership",
                  description: "Lifetime access to premium features - One time payment",
                },
                unit_amount: 150000, // BDT 1500
              },
              quantity: 1,
            },
          ],
          mode: "payment",
          success_url: `${baseUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}&userId=${userId}`,
          cancel_url: `${baseUrl}/payment/cancel?reason=cancelled`,
          customer_email: userEmail,
          metadata: {
            userId: userId,
            userEmail: userEmail,
          },
        });

        console.log(`✅ Checkout session created: ${session.id}`);
        res.json({ url: session.url });
      } catch (error) {
        console.error("❌ Checkout session error:", error);
        res.status(500).json({ 
          error: error.message || "Failed to create payment session" 
        });
      }
    });

    // GET /api/verify-payment - Check if payment was successful
    app.get("/api/verify-payment", verifyToken, async (req, res) => {
      try {
        if (!stripe) {
          return res.status(400).json({ error: "Stripe not configured" });
        }

        const { session_id } = req.query;

        if (!session_id) {
          return res.status(400).json({ error: "Missing session_id" });
        }

        console.log(`🔍 Verifying payment for session: ${session_id}`);

        const stripeSession = await stripe.checkout.sessions.retrieve(session_id);

        if (stripeSession.payment_status === "paid") {
          // Mark user as premium in database
          const result = await usersCollection.updateOne(
            { _id: req.user._id },
            {
              $set: {
                isPremium: true,
                premiumActivatedAt: new Date(),
                stripeSessionId: session_id,
                updatedAt: new Date()
              },
            }
          );

          if (result.modifiedCount === 1) {
            console.log(`✅ User ${req.user.email} upgraded to premium in database`);
            
            // CRITICAL: Update all user sessions with new premium status
            await updateUserSessions(req.user._id, {
              isPremium: true,
              premiumActivatedAt: new Date()
            });
            
            // Update the user object in memory
            req.user.isPremium = true;
            
            // Get updated user from database
            const updatedUser = await usersCollection.findOne({ _id: req.user._id });

            return res.json({
              success: true,
              message: "Payment verified and premium activated!",
              isPremium: true,
              user: {
                ...updatedUser,
                isPremium: true
              }
            });
          }

          return res.json({
            success: false,
            message: "Failed to update user premium status",
            isPremium: false,
          });
        }

        res.json({
          success: false,
          message: "Payment not completed",
          isPremium: false,
        });
      } catch (error) {
        console.error("❌ Verify payment error:", error);
        res.status(500).json({ error: error.message });
      }
    });

    // GET /api/user/premium-status
    app.get("/api/user/premium-status", verifyToken, async (req, res) => {
      try {
        // Get fresh user data from database
        const user = await usersCollection.findOne({
          _id: req.user._id,
        });

        if (!user) {
          return res.status(404).json({ message: "User not found" });
        }

        // Also update session if premium status changed
        if (user.isPremium && !req.user.isPremium) {
          await updateUserSessions(req.user._id, {
            isPremium: true,
            premiumActivatedAt: user.premiumActivatedAt
          });
        }

        res.json({
          isPremium: user.isPremium || false,
          premiumActivatedAt: user.premiumActivatedAt || null,
        });
      } catch (error) {
        res.status(500).json({ message: error.message });
      }
    });

    // ===== LESSON ROUTES =====

    app.post("/api/lessons", verifyToken, async (req, res) => {
      try {
        const lesson = req.body;

        const newLesson = {
          title: lesson.title,
          description: lesson.description,
          category: lesson.category,
          emotionalTone: lesson.emotionalTone,
          image: lesson.image || "",
          visibility: lesson.visibility || "public",
          accessLevel: req.user.isPremium ? lesson.accessLevel : "free",
          likes: [],
          likesCount: 0,
          favoritesCount: 0,
          creatorId: req.user._id.toString(),
          creatorName: req.user.name,
          creatorEmail: req.user.email,
          creatorPhoto: req.user.photoURL || "",
          createdAt: new Date(),
          updatedAt: new Date(),
        };

        const result = await lessonsCollection.insertOne(newLesson);

        res.status(201).send({
          success: true,
          lesson: {
            ...newLesson,
            _id: result.insertedId,
          },
        });
      } catch (error) {
        res.status(500).send({
          success: false,
          message: error.message,
        });
      }
    });

    app.get("/api/lessons", async (req, res) => {
      try {
        const page = parseInt(req.query.page) || 1;
        const perPage = parseInt(req.query.perPage) || 6;
        const skip = (page - 1) * perPage;

        const { search, category, emotionalTone, sort } = req.query;

        const andConditions = [{ visibility: "public" }];

        if (search) {
          andConditions.push({
            $or: [
              { title: { $regex: search, $options: "i" } },
              { description: { $regex: search, $options: "i" } },
            ],
          });
        }

        if (category && category !== "all") {
          andConditions.push({ category });
        }

        if (emotionalTone && emotionalTone !== "all") {
          andConditions.push({ emotionalTone });
        }

        const query = { $and: andConditions };

        let sortObj = { createdAt: -1 };

        if (sort === "most_liked") sortObj = { likesCount: -1 };
        if (sort === "most_saved") sortObj = { favoritesCount: -1 };

        const total = await lessonsCollection.countDocuments(query);

        const lessons = await lessonsCollection
          .find(query)
          .sort(sortObj)
          .skip(skip)
          .limit(perPage)
          .toArray();

        res.send({
          lessons,
          total,
          page,
          perPage,
          totalPages: Math.ceil(total / perPage),
        });
      } catch (err) {
        res.status(500).send({ message: err.message });
      }
    });

    app.get("/api/lessons/user", verifyToken, async (req, res) => {
      try {
        const lessons = await lessonsCollection
          .find({ creatorId: req.user._id.toString() })
          .sort({ createdAt: -1 })
          .toArray();

        res.send({ lessons });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.get("/api/lessons/:id", async (req, res) => {
      try {
        const user = await getUserFromToken(req);

        const lesson = await lessonsCollection.findOne({
          _id: new ObjectId(req.params.id),
        });

        if (!lesson) {
          return res.status(404).send({ message: "Not found" });
        }

        if (lesson.accessLevel === "free") {
          return res.send({ lesson, hasAccess: true });
        }

        if (lesson.accessLevel === "premium") {
          if (user?.isPremium) {
            return res.send({ lesson, hasAccess: true });
          }

          return res.send({
            lesson: stripPremiumFields(lesson),
            hasAccess: false,
            message: "Premium required",
          });
        }

        res.send({ lesson, hasAccess: true });
      } catch (err) {
        res.status(500).send({ message: err.message });
      }
    });

    app.delete("/api/lessons/:id", verifyToken, async (req, res) => {
      try {
        const result = await lessonsCollection.deleteOne({
          _id: new ObjectId(req.params.id),
          creatorId: req.user._id.toString(),
        });

        res.send(result);
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // ===== FAVORITES =====

    app.get("/api/favorites", verifyToken, async (req, res) => {
      try {
        const favorites = await favoritesCollection
          .find({ userId: req.user._id.toString() })
          .toArray();

        res.send(favorites);
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.post("/api/favorites", verifyToken, async (req, res) => {
      try {
        const { lessonId } = req.body;

        await favoritesCollection.insertOne({
          lessonId,
          userId: req.user._id.toString(),
          createdAt: new Date(),
        });

        await lessonsCollection.updateOne(
          { _id: new ObjectId(lessonId) },
          { $inc: { favoritesCount: 1 } }
        );

        res.send({ success: true });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.delete("/api/favorites/:lessonId", verifyToken, async (req, res) => {
      try {
        await favoritesCollection.deleteOne({
          lessonId: req.params.lessonId,
          userId: req.user._id.toString(),
        });

        await lessonsCollection.updateOne(
          { _id: new ObjectId(req.params.lessonId) },
          { $inc: { favoritesCount: -1 } }
        );

        res.send({ success: true });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // ===== LIKES =====

    app.patch("/api/lessons/:id/like", verifyToken, async (req, res) => {
      try {
        const lesson = await lessonsCollection.findOne({
          _id: new ObjectId(req.params.id),
        });

        if (!lesson) {
          return res.status(404).send({ message: "Not found" });
        }

        const userId = req.user._id.toString();
        const alreadyLiked = lesson.likes?.includes(userId);

        if (alreadyLiked) {
          await lessonsCollection.updateOne(
            { _id: lesson._id },
            { $pull: { likes: userId }, $inc: { likesCount: -1 } }
          );

          return res.send({
            liked: false,
            likesCount: lesson.likesCount - 1,
          });
        }

        await lessonsCollection.updateOne(
          { _id: lesson._id },
          { $addToSet: { likes: userId }, $inc: { likesCount: 1 } }
        );

        res.send({
          liked: true,
          likesCount: lesson.likesCount + 1,
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // ===== REPORTS =====

    app.post("/api/reports", verifyToken, async (req, res) => {
      try {
        const report = {
          lessonId: req.body.lessonId,
          reporterUserId: req.user._id.toString(),
          reportedUserEmail: req.user.email,
          reason: req.body.reason,
          timestamp: new Date(),
        };

        await lessonReportsCollection.insertOne(report);

        res.send({ success: true });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // ===== COMMENTS =====

    app.get("/api/lessons/:id/comments", async (req, res) => {
      try {
        const comments = await commentsCollection
          .find({ lessonId: req.params.id })
          .sort({ createdAt: -1 })
          .toArray();

        res.send(comments);
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    app.post("/api/lessons/:id/comments", verifyToken, async (req, res) => {
      try {
        const { text } = req.body;

        if (!text || !text.trim()) {
          return res.status(400).send({ message: "Comment text is required" });
        }

        const comment = {
          lessonId: req.params.id,
          text: text.trim(),
          userId: req.user._id.toString(),
          userName: req.user.name,
          userPhoto: req.user.photoURL || "",
          createdAt: new Date(),
        };

        const result = await commentsCollection.insertOne(comment);

        res.status(201).send({
          success: true,
          comment: { ...comment, _id: result.insertedId },
        });
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // ===== RELATED LESSONS =====

    app.get("/api/lessons/:id/related", async (req, res) => {
      try {
        const lesson = await lessonsCollection.findOne({
          _id: new ObjectId(req.params.id),
        });

        if (!lesson) {
          return res.status(404).send({ message: "Not found" });
        }

        const related = await lessonsCollection
          .find({
            _id: { $ne: lesson._id },
            visibility: "public",
            $or: [
              { category: lesson.category },
              { emotionalTone: lesson.emotionalTone },
            ],
          })
          .limit(6)
          .toArray();

        res.send(related);
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // ===== AUTHOR LESSONS =====

    app.get("/api/lessons/by-creator/:email", async (req, res) => {
      try {
        const lessons = await lessonsCollection
          .find({ creatorEmail: req.params.email })
          .sort({ createdAt: -1 })
          .toArray();

        res.send(lessons);
      } catch (error) {
        res.status(500).send({ message: error.message });
      }
    });

    // ===== ADMIN APIs =====

    app.get("/api/users", verifyToken, verifyAdmin, async (req, res) => {
      try {
        const query = {};
        if (req.query.role) query.role = req.query.role;
        if (req.query.search) {
          query.$or = [
            { name: { $regex: req.query.search, $options: "i" } },
            { email: { $regex: req.query.search, $options: "i" } },
          ];
        }

        const users = await usersCollection
          .find(query)
          .sort({ createdAt: -1 })
          .toArray();

        res.send(users);
      } catch (err) {
        res.status(500).send({ message: err.message });
      }
    });

    app.patch(
      "/api/tickets/:id/verify",
      verifyToken,
      verifyAdmin,
      async (req, res) => {
        try {
          const { verificationStatus } = req.body;
          const result = await ticketsCollection.updateOne(
            { _id: new ObjectId(req.params.id) },
            { $set: { verificationStatus, updatedAt: new Date() } }
          );
          res.send(result);
        } catch (err) {
          res.status(500).send({ message: err.message });
        }
      }
    );

    app.patch(
      "/api/tickets/:id/advertise",
      verifyToken,
      verifyAdmin,
      async (req, res) => {
        try {
          const { isAdvertised } = req.body;

          if (isAdvertised) {
            const count = await ticketsCollection.countDocuments({
              isAdvertised: true,
            });
            if (count >= 6) {
              return res.status(400).send({
                message: "Maximum 6 tickets can be advertised at a time",
              });
            }
          }

          const result = await ticketsCollection.updateOne(
            { _id: new ObjectId(req.params.id) },
            { $set: { isAdvertised, updatedAt: new Date() } }
          );
          res.send(result);
        } catch (err) {
          res.status(500).send({ message: err.message });
        }
      }
    );

    app.patch(
      "/api/users/:id/role",
      verifyToken,
      verifyAdmin,
      async (req, res) => {
        try {
          const { role } = req.body;
          const result = await usersCollection.updateOne(
            { _id: new ObjectId(req.params.id) },
            { $set: { role, updatedAt: new Date() } }
          );
          res.send(result);
        } catch (err) {
          res.status(500).send({ message: err.message });
        }
      }
    );

    app.patch(
      "/api/users/:id/fraud",
      verifyToken,
      verifyAdmin,
      async (req, res) => {
        try {
          const { isFraud } = req.body;
          const result = await usersCollection.updateOne(
            { _id: new ObjectId(req.params.id) },
            { $set: { isFraud, updatedAt: new Date() } }
          );

          if (isFraud) {
            const user = await usersCollection.findOne({
              _id: new ObjectId(req.params.id),
            });
            if (user) {
              await ticketsCollection.updateMany(
                { vendorEmail: user.email },
                { $set: { isHidden: true } }
              );
            }
          }

          res.send(result);
        } catch (err) {
          res.status(500).send({ message: err.message });
        }
      }
    );

    app.get("/api/users/me", verifyToken, async (req, res) => {
      try {
        res.send(req.user);
      } catch (err) {
        res.status(500).send({ message: err.message });
      }
    });

    app.patch("/api/bookings/:id/pay", async (req, res) => {
      try {
        const { status, transactionId, amount, paidAt } = req.body;

        const bookingResult = await bookingsCollection.updateOne(
          { _id: new ObjectId(req.params.id) },
          {
            $set: {
              status,
              transactionId,
              amount,
              paidAt,
              updatedAt: new Date(),
            },
          }
        );

        const booking = await bookingsCollection.findOne({
          _id: new ObjectId(req.params.id),
        });

        if (booking) {
          await ticketsCollection.updateOne(
            { _id: new ObjectId(booking.ticketId) },
            { $inc: { quantity: -booking.quantity } }
          );

          await transactionsCollection.insertOne({
            userId: booking.userId,
            userEmail: booking.userEmail,
            ticketId: booking.ticketId,
            ticketTitle: booking.ticketTitle,
            bookingId: req.params.id,
            transactionId,
            amount,
            paidAt,
            createdAt: new Date(),
          });
        }

        res.send(bookingResult);
      } catch (err) {
        res.status(500).send({ message: err.message });
      }
    });

    app.get("/api/transactions", verifyToken, async (req, res) => {
      try {
        const query = {};
        if (req.query.userId) query.userId = req.query.userId;
        if (req.query.userEmail) query.userEmail = req.query.userEmail;

        const transactions = await transactionsCollection
          .find(query)
          .sort({ createdAt: -1 })
          .toArray();

        res.send(transactions);
      } catch (err) {
        res.status(500).send({ message: err.message });
      }
    });

    app.get("/api/admin/stats", verifyToken, verifyAdmin, async (req, res) => {
      try {
        const [
          totalUsers,
          totalVendors,
          totalTickets,
          totalBookings,
          totalTransactions,
        ] = await Promise.all([
          usersCollection.countDocuments({ role: "user" }),
          usersCollection.countDocuments({ role: "vendor" }),
          ticketsCollection.countDocuments(),
          bookingsCollection.countDocuments(),
          transactionsCollection.countDocuments(),
        ]);

        const transactions = await transactionsCollection.find({}).toArray();
        const totalRevenue = transactions.reduce(
          (sum, t) => sum + (t.amount || 0),
          0
        );

        res.send({
          totalUsers,
          totalVendors,
          totalTickets,
          totalBookings,
          totalRevenue,
          totalTransactions,
        });
      } catch (err) {
        res.status(500).send({ message: err.message });
      }
    });

    console.log("✅ All routes registered successfully!");
  } catch (error) {
    console.error("❌ Failed to connect to MongoDB:", error);
  }
}

run().catch(console.dir);

app.get("/", (req, res) => {
  res.send("Welcome to Ghurni Server!");
});

app.listen(PORT, () => {
  console.log(`🚀 Server is running on port ${PORT}`);
  console.log(`🔗 Visit: http://localhost:${PORT}`);
});