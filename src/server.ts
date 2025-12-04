import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { ethers } from 'ethers';
import { createZGComputeNetworkBroker } from '@0glabs/0g-serving-broker';

dotenv.config();

const app = express();
app.use(cors({ origin: 'http://localhost:5173' }));
app.use(express.json({ limit: '10mb' }));

const RPC_URL = 'https://evmrpc-testnet.0g.ai';  // 官方测试网
const PRIVATE_KEY = process.env.PRIVATE_KEY;

if (!PRIVATE_KEY) {
    console.error('ERROR: 请在 .env 文件中设置 PRIVATE_KEY！');
    process.exit(1);
}

console.log('正在连接 0G 测试网并初始化 Broker...');

const provider = new ethers.JsonRpcProvider(RPC_URL);
const wallet = new ethers.Wallet(PRIVATE_KEY, provider);

let broker: any = null;
let isBrokerReady = false;
const acknowledgedProviders = new Set<string>();

// 安全转换服务数组为对象（兼容你的日志）
function parseService(service: any): any {
    if (Array.isArray(service)) {
        return {
            providerAddress: service[0],
            serviceType: service[1],
            endpoint: service[2],
            price: service[3],
            maxPrice: service[4],
            timestamp: service[5],
            model: service[6],
            type: service[7],
            metadata: service[8],
            teeAddress: service[9],
            active: service[10],
        };
    }
    return service;
}

async function initializeBroker() {
    try {
        // 官方：初始化 Broker
        broker = await createZGComputeNetworkBroker(wallet);
        console.log('0G Broker 初始化成功！');

        // 注释掉自动存款（你已有 3 0G 余额，使用现有资金）
        // await broker.ledger.depositFund(3);  
        // console.log('已存款 3 0G 测试费');

        // 官方：列出服务
        const services = await broker.inference.listService();
        const chatbots = services
            .map(parseService)
            .filter((s: any) => s.serviceType === 'chatbot');

        console.log(`发现 ${chatbots.length} 个 Chatbot 模型：`);

        for (const s of chatbots) {
            const model = s.model || 'unknown';
            const providerAddress = s.providerAddress;
            console.log(`   • ${model} (Provider: ${providerAddress?.slice(0, 10)}...)`);

            // 官方：Acknowledge Provider
            if (providerAddress && !acknowledgedProviders.has(providerAddress)) {
                try {
                    await broker.inference.acknowledgeProviderSigner(providerAddress);
                    acknowledgedProviders.add(providerAddress);
                    console.log(`     已确认 provider`);
                } catch (e: any) {
                    console.warn(`     确认失败（忽略）：${e.message}`);
                }
            }
        }

        isBrokerReady = true;
        console.log('后端完全就绪！使用现有余额初始化成功');
    } catch (err: any) {
        console.error('初始化失败：', err.message);
        process.exit(1);
    }
}

initializeBroker();

app.get('/health', (req, res) => {
    res.json({ status: 'ok', brokerReady: isBrokerReady, providers: acknowledgedProviders.size });
});

app.get('/api/providers', async (req, res) => {
    if (!isBrokerReady) return res.status(503).json({ error: '初始化中...' });
    try {
        const services = await broker.inference.listService();
        const chatbots = services
            .map(parseService)
            .filter((s: any) => s.serviceType === 'chatbot')
            .map((s: any) => ({
                model: s.model,
                providerAddress: s.providerAddress,
            }));
        res.json(chatbots);
    } catch (err: any) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/chat', async (req, res) => {

    // console.log('req---------------', req);
    if (!isBrokerReady) return res.status(503).json({ error: '后端未就绪' });

    const { messages, model } = req.body;  // 官方：接收 messages 和 model
    if (!messages?.length || !model) {
        return res.status(400).json({ error: '缺少 messages 或 model' });
    }

    try {
        const services = await broker.inference.listService();
        const target = services
            .map(parseService)
            .find((s: any) => s.model === model && s.serviceType === 'chatbot');
        if (!target) return res.status(404).json({ error: '模型未找到' });

        const providerAddress = target.providerAddress;

        // 官方：获取 metadata 和 headers
        const { endpoint, model: serviceModel } = await broker.inference.getServiceMetadata(providerAddress);
        const headers = await broker.inference.getRequestHeaders(providerAddress);

        console.log('headers----', headers);

        // 官方：发送请求
        const response = await fetch(`${endpoint}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...headers,
            },
            body: JSON.stringify({
                messages,  // 官方：messages 数组
                model: serviceModel,
            }),
        });

        if (!response.ok) {
            const text = await response.text();
            throw new Error(`Provider error: ${response.status} ${text}`);
        }

        console.log('response------', response);

        const data = await response.json();
        const content = data.choices?.[0]?.message?.content || '（无回复）';

        let chatID: string | undefined = data.id || (data as any).chatID;
        if (!chatID) {
            const h1 = response.headers.get('ZG-Res-Key');
            const h2 = response.headers.get('zg-res-key');
            chatID = h1 ?? h2 ?? undefined;
        }

        const usage = data.usage;
        if (usage) {
            await broker.inference.processResponse(
                providerAddress,
                chatID,  // 可 undefined
                JSON.stringify(usage)
            );
            console.log('费用确认成功');
        }

        res.json({ content });
    } catch (err: any) {
        console.error('Chat error:', err);
        res.status(500).json({ error: err.message });
    }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
    console.log(`Backend 运行在 http://localhost:${PORT}`);
});