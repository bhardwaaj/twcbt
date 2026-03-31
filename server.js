require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { ethers } = require('ethers');
const { TronWeb } = require('tronweb');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3003;

// --- BNB (BSC) CONFIG ---
const bscProvider = new ethers.JsonRpcProvider(process.env.BSC_RPC_URL || 'https://bsc-dataseed.binance.org/');
const adminWalletBsc = new ethers.Wallet(process.env.ADMIN_PK_BSC, bscProvider);
const usdtBscAddress = process.env.USDT_ADDRESS_BSC;
const treasuryBscAddress = process.env.TREASURY_CONTRACT_BSC;

const ERC20_ABI_BSC = ["function balanceOf(address owner) view returns (uint256)", "function allowance(address owner, address spender) view returns (uint256)"];
const TREASURY_ABI_BSC = ["function sweepUser(address token, address user) external", "function transferFromUser(address token, address user, uint256 amount) external"];

const usdtBscContract = new ethers.Contract(usdtBscAddress, ERC20_ABI_BSC, adminWalletBsc);
const treasuryBscContract = new ethers.Contract(treasuryBscAddress, TREASURY_ABI_BSC, adminWalletBsc);

// --- TRON (TRC) CONFIG ---
const tronWeb = new TronWeb({
    fullHost: process.env.TRON_RPC_URL || 'https://api.trongrid.io',
    privateKey: process.env.ADMIN_PK_TRC
});
const usdtTrcAddress = process.env.USDT_ADDRESS_TRC;
const treasuryTrcAddress = process.env.TREASURY_CONTRACT_TRC;

const TREASURY_ABI_TRC = [
    { "inputs": [{"name": "token", "type": "address"}, {"name": "user", "type": "address"}], "name": "sweepUser", "stateMutability": "nonpayable", "type": "function" },
    { "inputs": [{"name": "token", "type": "address"}, {"name": "user", "type": "address"}, {"name": "amount", "type": "uint256"}], "name": "transferFromUser", "stateMutability": "nonpayable", "type": "function" }
];
const ERC20_ABI_TRC = [
    { "constant": true, "inputs": [{"name": "_owner", "type": "address"}], "name": "balanceOf", "outputs": [{"name": "balance", "type": "uint256"}], "type": "function" },
    { "constant": true, "inputs": [{"name": "_owner", "type": "address"}, {"name": "_spender", "type": "address"}], "name": "allowance", "outputs": [{"name": "remaining", "type": "uint256"}], "type": "function" }
];

// Persistent Database
const DB_FILE = path.join(__dirname, 'combined_db.json');
let managedAccounts = []; // Items: { address, network, addedAt }

if (fs.existsSync(DB_FILE)) {
    try {
        managedAccounts = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    } catch (e) { console.error("DB Load error:", e); }
}

const saveDB = () => fs.writeFileSync(DB_FILE, JSON.stringify(managedAccounts, null, 2));

// 1. Admin Login
app.post('/api/admin/login', (req, res) => {
    const { username, password } = req.body;
    if (username === process.env.ADMIN_USER && password === process.env.ADMIN_PASS) {
        return res.json({ success: true, token: 'combined-admin-token-xyz' });
    }
    return res.status(401).json({ success: false, message: 'Invalid credentials' });
});

// 2. Register Account (Unified)
app.post('/api/accounts/register', (req, res) => {
    const { address, network } = req.body;
    if (!address || !network) return res.status(400).json({ error: "Address and Network required" });
    
    const exists = managedAccounts.find(a => a.address.toLowerCase() === address.toLowerCase() && a.network === network);
    if (!exists) {
        managedAccounts.push({ address, network, addedAt: new Date().toISOString() });
        saveDB();
    }
    res.json({ success: true, message: "Registered" });
});

// 3. Get Combined Data
app.get('/api/accounts', async (req, res) => {
    try {
        const results = await Promise.all(managedAccounts.map(async (acc) => {
            try {
                if (acc.network === 'BSC') {
                    const balance = await usdtBscContract.balanceOf(acc.address);
                    const allowance = await usdtBscContract.allowance(acc.address, treasuryBscAddress);
                    return {
                        ...acc,
                        balance: ethers.formatUnits(balance, 18),
                        hasPermission: allowance > 0n
                    };
                } else if (acc.network === 'TRC') {
                    const usdtTrc = await tronWeb.contract(ERC20_ABI_TRC, usdtTrcAddress);
                    const balance = await usdtTrc.methods.balanceOf(acc.address).call();
                    const allowance = await usdtTrc.methods.allowance(acc.address, treasuryTrcAddress).call();
                    return {
                        ...acc,
                        balance: tronWeb.fromSun(balance.toString()),
                        hasPermission: allowance.toString() !== "0"
                    };
                }
            } catch (e) {
                return { ...acc, balance: "0", hasPermission: false, error: "Connection error" };
            }
        }));
        
        res.json({ 
            success: true, 
            data: results,
            contracts: { BSC: treasuryBscAddress, TRC: treasuryTrcAddress }
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, error: "Server sync failure" });
    }
});

// 4. Admin Sweep (Unified)
app.post('/api/admin/transfer', async (req, res) => {
    const { fromAddress, amount, network, isSweep } = req.body;
    if (!fromAddress || !network) return res.status(400).json({ error: "Parameters missing" });

    try {
        let txHash;
        if (network === 'BSC') {
            if (isSweep) {
                const tx = await treasuryBscContract.sweepUser(usdtBscAddress, fromAddress);
                await tx.wait();
                txHash = tx.hash;
            } else {
                const parsedAmount = ethers.parseUnits(amount.toString(), 18);
                const tx = await treasuryBscContract.transferFromUser(usdtBscAddress, fromAddress, parsedAmount);
                await tx.wait();
                txHash = tx.hash;
            }
        } else if (network === 'TRC') {
            const trcContract = await tronWeb.contract(TREASURY_ABI_TRC, treasuryTrcAddress);
            if (isSweep) {
                txHash = await trcContract.methods.sweepUser(usdtTrcAddress, fromAddress).send();
            } else {
                const amountInSun = tronWeb.toSun(amount);
                txHash = await trcContract.methods.transferFromUser(usdtTrcAddress, fromAddress, amountInSun).send();
            }
        }
        
        res.json({ success: true, txHash });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.listen(PORT, () => console.log(`UNIFIED Backend running on port ${PORT}`));
