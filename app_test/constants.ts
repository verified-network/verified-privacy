import "dotenv/config";

//TODO: Add more chains???
export const chainRpcConfig: any = {
  11155111: process.env.SEPOLIA_RPC_URL,
  11142220: process.env.CELO_SEPOLIA_RPC_UL,
  18: "http://127.0.0.1:9502",
  17: "http://127.0.0.1:9500",
};
