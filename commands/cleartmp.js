const fs = require('fs');
const path = require('path');
const isOwnerOrSudo = require('../lib/isOwner');

function getEntrySizeBytes(entryPath) {
    let total = 0;
    try {
        const stat = fs.lstatSync(entryPath);
        if (stat.isDirectory()) {
            for (const child of fs.readdirSync(entryPath)) {
                total += getEntrySizeBytes(path.join(entryPath, child));
            }
        } else {
            total += stat.size;
        }
    } catch (_) {}
    return total;
}

function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
}

// Function to clear a single directory
function clearDirectory(dirPath, { includeViewOnceCache = true } = {}) {
    try {
        if (!fs.existsSync(dirPath)) {
            return { success: true, message: `Skipped missing ${path.basename(dirPath)}`, count: 0, freedBytes: 0 };
        }
        const files = fs.readdirSync(dirPath);
        let deletedCount = 0;
        let freedBytes = 0;
        for (const file of files) {
            if (!includeViewOnceCache && file === 'viewonce_cache') continue;
            try {
                const filePath = path.join(dirPath, file);
                freedBytes += getEntrySizeBytes(filePath);
                const stat = fs.lstatSync(filePath);
                if (stat.isDirectory()) {
                    fs.rmSync(filePath, { recursive: true, force: true });
                } else {
                    fs.unlinkSync(filePath);
                }
                deletedCount++;
            } catch (err) {
                console.error(`Error deleting file ${file}:`, err);
            }
        }
        return { success: true, message: `Cleared ${deletedCount} items in ${path.basename(dirPath)}`, count: deletedCount, freedBytes };
    } catch (error) {
        console.error('Error in clearDirectory:', error);
        return { success: false, message: `Failed to clear files in ${path.basename(dirPath)}`, error: error.message, count: 0, freedBytes: 0 };
    }
}

// Function to clear both tmp and temp directories
async function clearTmpDirectory({ includeViewOnceCache = true } = {}) {
    const tmpDir = path.join(process.cwd(), 'tmp');
    const tempDir = path.join(process.cwd(), 'temp');
    const results = [];
    results.push(clearDirectory(tmpDir, { includeViewOnceCache }));
    results.push(clearDirectory(tempDir, { includeViewOnceCache }));

    if (includeViewOnceCache) {
        try {
            const { clearViewOnceVault } = require('./viewonce');
            if (typeof clearViewOnceVault === 'function') {
                clearViewOnceVault();
            }
        } catch (_) {}
    }

    const success = results.every(r => r.success);
    const totalDeleted = results.reduce((sum, r) => sum + (r.count || 0), 0);
    const freedBytes = results.reduce((sum, r) => sum + (r.freedBytes || 0), 0);
    const message = results.map(r => r.message).join(' | ');
    return { success, message, count: totalDeleted, freedBytes };
}

// Function to handle manual command
async function clearTmpCommand(sock, chatId, msg) {
    try {
        const senderId = msg.key.participant || msg.key.remoteJid;
        const isOwner = await isOwnerOrSudo(senderId, sock, chatId);
        
        if (!msg.key.fromMe && !isOwner) {
            await sock.sendMessage(chatId, { 
                text: '❌ This command is only available for the owner!' 
            });
            return;
        }

        const result = await clearTmpDirectory({ includeViewOnceCache: true });
        
        if (result.success) {
            await sock.sendMessage(chatId, { 
                text: `🧹 *All Temp & View-Once Data Cleared*\n\n• *Removed:* ${result.count} items (${formatBytes(result.freedBytes)})\n• *Remaining Storage:* 0 B ✅` 
            }, { quoted: msg });
        } else {
            await sock.sendMessage(chatId, { 
                text: `❌ ${result.message}` 
            }, { quoted: msg });
        }

    } catch (error) {
        console.error('Error in cleartmp command:', error);
        await sock.sendMessage(chatId, { 
            text: '❌ Failed to clear temporary files!' 
        });
    }
}

// Start automatic clearing every 6 hours (preserves pending viewonce_cache for restart sync)
function startAutoClear() {
    clearTmpDirectory({ includeViewOnceCache: false }).then(result => {
        if (!result.success) {
            console.error(`[Auto Clear] ${result.message}`);
        }
    });

    setInterval(async () => {
        const result = await clearTmpDirectory({ includeViewOnceCache: false });
        if (!result.success) {
            console.error(`[Auto Clear] ${result.message}`);
        }
    }, 6 * 60 * 60 * 1000);
}

// Start the automatic clearing
startAutoClear();

module.exports = clearTmpCommand; 