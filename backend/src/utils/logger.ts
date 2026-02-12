export const logger = {
  info: (msg: string, data?: any) => {
    console.log(`[INFO] ${msg}`, data ? JSON.stringify(data) : '');
  },
  warn: (msg: string, data?: any) => {
    console.warn(`[WARN] ${msg}`, data ? JSON.stringify(data) : '');
  },
  error: (msg: string, data?: any) => {
    console.error(`[ERROR] ${msg}`, data ? JSON.stringify(data) : '');
  }
};
