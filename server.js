const path = require('path');
const dns = require('dns');
require('dotenv').config({ path: path.join(__dirname, '.env') });

// Windows: link-local / IPv6 DNS often makes Node fail Atlas SRV lookups (querySrv ECONNREFUSED).
if (process.platform === 'win32' && String(process.env.MONGODB_URI || '').startsWith('mongodb+srv://')) {
    dns.setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1']);
}

const http = require('http');
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const multer = require('multer');
const fs = require('fs');
const mongoose = require('mongoose');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

const useMemoryMongo = process.env.USE_MEMORY_MONGO === '1';
const MONGODB_URI = process.env.MONGODB_URI;
if (!useMemoryMongo && !MONGODB_URI) {
    console.error('Missing MONGODB_URI. Create backend/.env from .env.example and set your Atlas connection string.');
    console.error('Or run locally without Atlas: npm run start:local');
    process.exit(1);
}

const JWT_SECRET =
    process.env.JWT_SECRET || 'dev_only_change_JWT_SECRET_in_env_for_production';

const ADMIN_SEED_PASSWORD = process.env.ADMIN_SEED_PASSWORD || 'adminpassword123';

function resolveUploadRoot() {
    const raw = (process.env.UPLOAD_ROOT || 'uploads').trim();
    return path.isAbsolute(raw) ? raw : path.join(__dirname, raw);
}

const uploadDir = resolveUploadRoot();
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

const maxImageUploadBytes =
    (Number(process.env.MAX_UPLOAD_MB_IMAGE) || Number(process.env.MAX_UPLOAD_MB) || 25) * 1024 * 1024;
// Use this limit when you add a dedicated video upload route (multer `limits.fileSize`).
const maxVideoUploadBytes =
    (Number(process.env.MAX_UPLOAD_MB_VIDEO) || 300) * 1024 * 1024;

const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        cb(null, Date.now() + '-' + file.originalname);
    }
});
const upload = multer({ storage, limits: { fileSize: maxImageUploadBytes } });

const serviceStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => cb(null, 'service-' + Date.now() + '-' + file.originalname)
});
const serviceUpload = multer({ storage: serviceStorage, limits: { fileSize: maxImageUploadBytes } });

const frontendRoot = path.join(__dirname, '..', 'frontend');

app.use(cors());
app.use(express.json());
app.use(express.static(frontendRoot));
app.get('/', (req, res) => {
    res.sendFile(path.join(frontendRoot, 'index.html'));
});
app.use('/uploads', express.static(uploadDir));

// MongoDB models
const baseSchemaOptions = { timestamps: true, versionKey: false };

const userSchema = new mongoose.Schema(
    {
        phone: { type: String, unique: true, required: true },
        password: { type: String, default: null },
        role: { type: String, default: 'user' }
    },
    baseSchemaOptions
);

const enquirySchema = new mongoose.Schema(
    {
        name: String,
        phone: String,
        address: String,
        service_title: String,
        extra_details: String
    },
    baseSchemaOptions
);

const applicationSchema = new mongoose.Schema(
    {
        name: String,
        phone: String,
        scheme_type: String,
        state: String,
        aadhaar_path: String,
        electricity_bill_path: String,
        status: { type: String, default: 'pending' }
    },
    baseSchemaOptions
);

const serviceSchema = new mongoose.Schema(
    {
        title_en: String,
        title_mr: String,
        description_en: String,
        description_mr: String,
        icon: String,
        image_path: String
    },
    baseSchemaOptions
);

const leadSchema = new mongoose.Schema(
    {
        name: { type: String, required: true },
        phone: String,
        email: String,
        status: { type: String, default: 'New' }, // New, Contacted, Site Survey Scheduled, Proposal Sent, Negotiation, Won, Lost
        assignedTo: { type: String, default: 'Unassigned' },
        notes: String
    },
    baseSchemaOptions
);

const projectSchema = new mongoose.Schema(
    {
        name: { type: String, required: true },
        phone: String,
        capacity: Number, // kW
        status: { type: String, default: 'Planning' }, // Planning, Survey Completed, Design Approved, Installation In Progress, Testing, Commissioned, Closed
        assignedEngineer: { type: String, default: 'Unassigned' },
        assignedTechnician: { type: String, default: 'Unassigned' }
    },
    baseSchemaOptions
);

const inventorySchema = new mongoose.Schema(
    {
        name: { type: String, required: true },
        category: String, // Solar Panels, Inverters, Batteries, Mounting Structures, Cables, Accessories
        stock: { type: Number, default: 0 },
        unitPrice: { type: Number, default: 0 },
        supplier: String,
        lowStockThreshold: { type: Number, default: 10 }
    },
    baseSchemaOptions
);

const ticketSchema = new mongoose.Schema(
    {
        name: { type: String, required: true },
        phone: String,
        title: String,
        description: String,
        priority: { type: String, default: 'Medium' }, // Low, Medium, High, Critical
        status: { type: String, default: 'Open' }, // Open, Assigned, In Progress, Resolved, Closed
        assignedTo: { type: String, default: 'Unassigned' },
        attachment_path: String
    },
    baseSchemaOptions
);

const invoiceSchema = new mongoose.Schema(
    {
        name: { type: String, required: true },
        amount: Number,
        tax: Number,
        total: Number,
        status: { type: String, default: 'Unpaid' }, // Unpaid, Paid, Overdue
        dueDate: String
    },
    baseSchemaOptions
);

const User = mongoose.model('User', userSchema);
const Enquiry = mongoose.model('Enquiry', enquirySchema);
const Application = mongoose.model('Application', applicationSchema);
const Service = mongoose.model('Service', serviceSchema);
const Lead = mongoose.model('Lead', leadSchema);
const Project = mongoose.model('Project', projectSchema);
const Inventory = mongoose.model('Inventory', inventorySchema);
const Ticket = mongoose.model('Ticket', ticketSchema);
const Invoice = mongoose.model('Invoice', invoiceSchema);

function normalizeFilePath(filePath) {
    return filePath ? filePath.replace(/\\/g, '/') : filePath;
}

function toClientDoc(doc) {
    return {
        ...doc.toObject(),
        id: String(doc._id),
        created_at: doc.createdAt
    };
}

async function seedDefaults() {
    const serviceCount = await Service.countDocuments();
    if (serviceCount === 0) {
        await Service.insertMany([
            {
                title_en: 'Solar Panel Installation',
                title_mr: 'सौर पॅनेल स्थापना',
                description_en: 'Professional installation for residential and commercial roofs.',
                description_mr: 'निवासी आणि व्यावसायिक छतासाठी व्यावसायिक स्थापना.',
                icon: '☀️'
            },
            {
                title_en: 'Govt Solar Scheme Approval',
                title_mr: 'सरकारी सौर योजना मंजुरी',
                description_en: 'Hassle-free approval for Maharashtra state solar subsidies.',
                description_mr: 'महाराष्ट्र राज्य सौर सबसिडीसाठी त्रासमुक्त मंजुरी.',
                icon: '📜'
            },
            {
                title_en: 'Site Survey / Visit',
                title_mr: 'साइट सर्वेक्षण / भेट',
                description_en: 'Expert site analysis to determine peak solar potential.',
                description_mr: 'कमाल सौर क्षमता निश्चित करण्यासाठी तज्ञ साइट विश्लेषण.',
                icon: '📍'
            },
            {
                title_en: 'Documentation Support',
                title_mr: 'कागदपत्रे समर्थन',
                description_en: 'Complete assistance with all necessary legal and technical docs.',
                description_mr: 'सर्व आवश्यक कायदेशीर आणि तांत्रिक दस्तऐवजांसह संपूर्ण सहाय्य.',
                icon: '📁'
            },
            {
                title_en: 'Maintenance & Repair',
                title_mr: 'देखभाल आणि दुरुस्ती',
                description_en: 'Regular cleaning and technical onsite support.',
                description_mr: 'नियमित स्वच्छता आणि तांत्रिक ऑनसाइट समर्थन.',
                icon: '🔧'
            },
            {
                title_en: 'Subsidy Assistance',
                title_mr: 'सबसिडी साहाय्य',
                description_en: 'End-to-end support to get your government subsidy credited.',
                description_mr: 'तुमची सरकारी सबसिडी जमा करण्यासाठी एंड-टू-एंड सपोर्ट.',
                icon: '💰'
            }
        ]);
        console.log('Seeded initial 6 services.');
    }

    const admin = await User.findOne({ role: 'admin' });
    if (!admin) {
        const hash = await bcrypt.hash(ADMIN_SEED_PASSWORD, 10);
        await User.create({ phone: 'admin', password: hash, role: 'admin' });
        console.log('Created default admin user (phone: admin). Set ADMIN_SEED_PASSWORD in .env to change the initial password.');
    }

    const leadCount = await Lead.countDocuments();
    if (leadCount === 0) {
        await Lead.insertMany([
            { name: 'Amit Sharma', phone: '9876543210', email: 'amit@example.com', status: 'New', notes: 'Interested in 5kW residential setup.' },
            { name: 'Pooja Patil', phone: '9123456789', email: 'pooja@example.com', status: 'Proposal Sent', notes: 'Sent quote for 3kW grid-tie system.' },
            { name: 'Vijay Kadam', phone: '9345678901', email: 'vijay@example.com', status: 'Site Survey Scheduled', notes: 'Scheduled survey for next Tuesday.' }
        ]);
        console.log('Seeded initial leads.');
    }

    const projectCount = await Project.countDocuments();
    if (projectCount === 0) {
        await Project.insertMany([
            { name: 'Ramesh Pawar', phone: '9456789012', capacity: 10, status: 'Design Approved', assignedEngineer: 'Rahul G.' },
            { name: 'Sanjay Deshmukh', phone: '9567890123', capacity: 5, status: 'Installation In Progress', assignedEngineer: 'Rahul G.', assignedTechnician: 'Milind S.' }
        ]);
        console.log('Seeded initial projects.');
    }

    const invCount = await Inventory.countDocuments();
    if (invCount === 0) {
        await Inventory.insertMany([
            { name: 'Waaree Mono PERC 450W Solar Panel', category: 'Solar Panels', stock: 120, unitPrice: 14500, supplier: 'Waaree Ltd', lowStockThreshold: 15 },
            { name: 'Havells 5kVA Hybrid Inverter', category: 'Inverters', stock: 14, unitPrice: 42000, supplier: 'Havells India', lowStockThreshold: 5 },
            { name: 'Lithium-ion 100Ah Battery pack', category: 'Batteries', stock: 8, unitPrice: 35000, supplier: 'Exide Industries', lowStockThreshold: 10 }
        ]);
        console.log('Seeded initial inventory.');
    }

    const ticketCount = await Ticket.countDocuments();
    if (ticketCount === 0) {
        await Ticket.insertMany([
            { name: 'Anil Shinde', phone: '9678901234', title: 'Inverter error code E03', description: 'Inverter trips and shows error code E03 during peak sunlight hours.', priority: 'High', status: 'In Progress', assignedTo: 'Milind S.' },
            { name: 'Deepa Mane', phone: '9789012345', title: 'Panel Cleaning Request', description: 'Routine cleaning service for rooftop panels.', priority: 'Low', status: 'Open' }
        ]);
        console.log('Seeded initial tickets.');
    }

    const invoiceCount = await Invoice.countDocuments();
    if (invoiceCount === 0) {
        await Invoice.insertMany([
            { name: 'Ramesh Pawar', amount: 122880, tax: 22120, total: 145000, status: 'Paid', dueDate: '2026-06-15' },
            { name: 'Sanjay Deshmukh', amount: 169491, tax: 30509, total: 200000, status: 'Unpaid', dueDate: '2026-06-30' }
        ]);
        console.log('Seeded initial invoices.');
    }
}

// Middleware to verify JWT
const authenticateJWT = (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (authHeader) {
        const token = authHeader.split(' ')[1];
        jwt.verify(token, JWT_SECRET, (err, user) => {
            if (err) return res.sendStatus(403);
            req.user = user;
            next();
        });
    } else {
        res.sendStatus(401);
    }
};

// Middleware to verify Admin
const authenticateAdmin = (req, res, next) => {
    authenticateJWT(req, res, () => {
        if (req.user && req.user.role === 'admin') {
            next();
        } else {
            res.sendStatus(403);
        }
    });
};

// Public services endpoint
app.get('/services', async (req, res) => {
    try {
        const services = await Service.find().sort({ createdAt: -1 });
        res.json(services.map(toClientDoc));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Enquiry endpoint
app.post('/enquiry', async (req, res) => {
    try {
        const { name, phone, address, service_title, extra_details } = req.body;
        if (!name || !phone) {
            return res.status(400).json({ error: 'Name and Phone are required' });
        }
        const enquiry = await Enquiry.create({ name, phone, address, service_title, extra_details });
        res.status(201).json({ message: 'Enquiry submitted successfully', id: String(enquiry._id) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Login endpoint (OTP simulation)
app.post('/login', async (req, res) => {
    try {
        const { phone, otp } = req.body;
        if (!phone || !otp) return res.status(400).json({ error: 'Phone and OTP required' });
        console.log(`Verifying OTP ${otp} for phone ${phone}... Success!`);

        let user = await User.findOne({ phone, role: 'user' });
        if (!user) {
            user = await User.create({ phone, role: 'user' });
            const token = jwt.sign({ id: String(user._id), phone: user.phone, role: user.role }, JWT_SECRET);
            return res.json({ token, message: 'Account created and logged in' });
        }

        const token = jwt.sign({ id: String(user._id), phone: user.phone, role: user.role }, JWT_SECRET);
        res.json({ token, message: 'Login successful' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Scheme apply endpoint
const applicationUpload = upload.fields([
    { name: 'aadhaar', maxCount: 1 },
    { name: 'electricityBill', maxCount: 1 }
]);
app.post('/scheme-apply', authenticateJWT, applicationUpload, async (req, res) => {
    try {
        const { name, phone, scheme_type, state } = req.body;
        const aadhaar_path =
            req.files && req.files.aadhaar ? normalizeFilePath(req.files.aadhaar[0].path) : null;
        const electricity_bill_path =
            req.files && req.files.electricityBill ? normalizeFilePath(req.files.electricityBill[0].path) : null;

        if (!name || !phone || !scheme_type || !state || !aadhaar_path || !electricity_bill_path) {
            return res.status(400).json({ error: 'All fields and documents are required' });
        }

        const appDoc = await Application.create({
            name,
            phone,
            scheme_type,
            state,
            aadhaar_path,
            electricity_bill_path
        });
        res.status(201).json({ message: 'Application submitted successfully', id: String(appDoc._id) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// User ticket submission endpoint
app.post('/tickets', upload.single('attachment'), async (req, res) => {
    try {
        const { name, phone, title, description, priority } = req.body;
        const attachment_path = req.file ? normalizeFilePath(req.file.path) : null;

        if (!name || !phone || !title || !description) {
            return res.status(400).json({ error: 'Name, Phone, Title, and Description are required' });
        }

        const ticket = await Ticket.create({
            name,
            phone,
            title,
            description,
            priority: priority || 'Medium',
            attachment_path
        });

        res.status(201).json({ message: 'Support ticket submitted successfully', id: String(ticket._id) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Fetch user's own tickets by phone
app.get('/tickets', async (req, res) => {
    try {
        const { phone } = req.query;
        if (!phone) {
            return res.status(400).json({ error: 'Phone query parameter is required' });
        }
        const tickets = await Ticket.find({ phone }).sort({ createdAt: -1 });
        res.json(tickets.map(toClientDoc));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Admin CRUD for services
app.post('/admin/services', authenticateAdmin, serviceUpload.single('image'), async (req, res) => {
    try {
        const { title_en, title_mr, description_en, description_mr, icon } = req.body;
        const image_path = req.file ? normalizeFilePath(req.file.path) : null;
        const service = await Service.create({
            title_en,
            title_mr,
            description_en,
            description_mr,
            icon,
            image_path
        });
        res.status(201).json({ message: 'Service added', id: String(service._id) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/admin/services/:id', authenticateAdmin, serviceUpload.single('image'), async (req, res) => {
    try {
        const { title_en, title_mr, description_en, description_mr, icon } = req.body;
        const update = { title_en, title_mr, description_en, description_mr, icon };
        if (req.file) {
            update.image_path = normalizeFilePath(req.file.path);
        }

        const updated = await Service.findByIdAndUpdate(req.params.id, update, { new: true });
        if (!updated) return res.status(404).json({ error: 'Service not found' });
        res.json({ message: 'Service updated' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/admin/services/:id', authenticateAdmin, async (req, res) => {
    try {
        const deleted = await Service.findByIdAndDelete(req.params.id);
        if (!deleted) return res.status(404).json({ error: 'Service not found' });
        res.json({ message: 'Service deleted' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Admin login
app.post('/admin-login', async (req, res) => {
    try {
        const { username, password } = req.body;
        const admin = await User.findOne({ phone: username, role: 'admin' });
        if (!admin) return res.status(401).json({ error: 'Invalid credentials' });

        const validPassword = await bcrypt.compare(password, admin.password || '');
        if (!validPassword) return res.status(401).json({ error: 'Invalid credentials' });

        const token = jwt.sign(
            { id: String(admin._id), phone: admin.phone, role: admin.role },
            JWT_SECRET
        );
        res.json({ token, message: 'Admin login successful' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Admin dashboard data
app.get('/admin/data', authenticateAdmin, async (req, res) => {
    try {
        const [enquiries, applications, services, users, leads, projects, inventory, tickets, invoices] = await Promise.all([
            Enquiry.find().sort({ createdAt: -1 }),
            Application.find().sort({ createdAt: -1 }),
            Service.find().sort({ createdAt: -1 }),
            User.find({}, { phone: 1, role: 1 }).sort({ createdAt: -1 }),
            Lead.find().sort({ createdAt: -1 }),
            Project.find().sort({ createdAt: -1 }),
            Inventory.find().sort({ createdAt: -1 }),
            Ticket.find().sort({ createdAt: -1 }),
            Invoice.find().sort({ createdAt: -1 })
        ]);

        res.json({
            enquiries: enquiries.map(toClientDoc),
            applications: applications.map(toClientDoc),
            services: services.map(toClientDoc),
            users: users.map(toClientDoc),
            leads: leads.map(toClientDoc),
            projects: projects.map(toClientDoc),
            inventory: inventory.map(toClientDoc),
            tickets: tickets.map(toClientDoc),
            invoices: invoices.map(toClientDoc)
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Lead CRUD API
app.post('/admin/leads', authenticateAdmin, async (req, res) => {
    try {
        const lead = await Lead.create(req.body);
        res.status(201).json(toClientDoc(lead));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.put('/admin/leads/:id', authenticateAdmin, async (req, res) => {
    try {
        const updated = await Lead.findByIdAndUpdate(req.params.id, req.body, { new: true });
        if (!updated) return res.status(404).json({ error: 'Lead not found' });
        res.json(toClientDoc(updated));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/admin/leads/:id', authenticateAdmin, async (req, res) => {
    try {
        const deleted = await Lead.findByIdAndDelete(req.params.id);
        if (!deleted) return res.status(404).json({ error: 'Lead not found' });
        res.json({ message: 'Lead deleted' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Project CRUD API
app.post('/admin/projects', authenticateAdmin, async (req, res) => {
    try {
        const project = await Project.create(req.body);
        res.status(201).json(toClientDoc(project));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.put('/admin/projects/:id', authenticateAdmin, async (req, res) => {
    try {
        const updated = await Project.findByIdAndUpdate(req.params.id, req.body, { new: true });
        if (!updated) return res.status(404).json({ error: 'Project not found' });
        res.json(toClientDoc(updated));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/admin/projects/:id', authenticateAdmin, async (req, res) => {
    try {
        const deleted = await Project.findByIdAndDelete(req.params.id);
        if (!deleted) return res.status(404).json({ error: 'Project not found' });
        res.json({ message: 'Project deleted' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Inventory CRUD API
app.post('/admin/inventory', authenticateAdmin, async (req, res) => {
    try {
        const item = await Inventory.create(req.body);
        res.status(201).json(toClientDoc(item));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.put('/admin/inventory/:id', authenticateAdmin, async (req, res) => {
    try {
        const updated = await Inventory.findByIdAndUpdate(req.params.id, req.body, { new: true });
        if (!updated) return res.status(404).json({ error: 'Inventory item not found' });
        res.json(toClientDoc(updated));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/admin/inventory/:id', authenticateAdmin, async (req, res) => {
    try {
        const deleted = await Inventory.findByIdAndDelete(req.params.id);
        if (!deleted) return res.status(404).json({ error: 'Inventory item not found' });
        res.json({ message: 'Inventory item deleted' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Ticket CRUD API
app.post('/admin/tickets', authenticateAdmin, async (req, res) => {
    try {
        const ticket = await Ticket.create(req.body);
        res.status(201).json(toClientDoc(ticket));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.put('/admin/tickets/:id', authenticateAdmin, async (req, res) => {
    try {
        const updated = await Ticket.findByIdAndUpdate(req.params.id, req.body, { new: true });
        if (!updated) return res.status(404).json({ error: 'Ticket not found' });
        res.json(toClientDoc(updated));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/admin/tickets/:id', authenticateAdmin, async (req, res) => {
    try {
        const deleted = await Ticket.findByIdAndDelete(req.params.id);
        if (!deleted) return res.status(404).json({ error: 'Ticket not found' });
        res.json({ message: 'Ticket deleted' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Invoice CRUD API
app.post('/admin/invoices', authenticateAdmin, async (req, res) => {
    try {
        const invoice = await Invoice.create(req.body);
        res.status(201).json(toClientDoc(invoice));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.put('/admin/invoices/:id', authenticateAdmin, async (req, res) => {
    try {
        const updated = await Invoice.findByIdAndUpdate(req.params.id, req.body, { new: true });
        if (!updated) return res.status(404).json({ error: 'Invoice not found' });
        res.json(toClientDoc(updated));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
app.delete('/admin/invoices/:id', authenticateAdmin, async (req, res) => {
    try {
        const deleted = await Invoice.findByIdAndDelete(req.params.id);
        if (!deleted) return res.status(404).json({ error: 'Invoice not found' });
        res.json({ message: 'Invoice deleted' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const MAX_PORT_TRIES = 30;

function listenWithFallback(port, endPort) {
    if (port > endPort) {
        console.error('No free port found in range. Set PORT in the environment to an open port.');
        process.exit(1);
    }

    const srv = http.createServer(app);
    srv.listen(port, () => {
        console.log(`Server running on http://localhost:${port}`);
        console.log(`Serving frontend from: ${frontendRoot}`);
        console.log('Open that URL in your browser (not the HTML file).');
        console.log('(Leave this terminal open — press Ctrl+C to stop.)');
    });

    srv.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            console.warn(`Port ${port} is in use, trying ${port + 1}...`);
            listenWithFallback(port + 1, endPort);
        } else {
            console.error('Server error:', err.message);
            process.exit(1);
        }
    });
}

async function start() {
    try {
        if (useMemoryMongo) {
            const { MongoMemoryServer } = require('mongodb-memory-server');
            const mongod = await MongoMemoryServer.create();
            await mongoose.connect(mongod.getUri(), { dbName: 'greenenergy' });
            console.log('Connected to in-memory MongoDB (npm run start:local).');
        } else {
            await mongoose.connect(MONGODB_URI);
            console.log('Connected to MongoDB.');
        }
        await seedDefaults();
        listenWithFallback(PORT, PORT + MAX_PORT_TRIES);
    } catch (err) {
        console.error('MongoDB connection failed:', err.message);
        process.exit(1);
    }
}

start();
