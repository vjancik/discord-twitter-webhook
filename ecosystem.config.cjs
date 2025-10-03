module.exports = {
  apps: [
    {
      name: 'Discord Polymarket Webhook',
      script: './dist/index.js',
      interpreter: 'node',
    //   interpreter_args: '--disable-warning ExperimentalWarning',
      max_restarts: 10,
      exp_backoff_restart_delay: 100,
      min_uptime: "15s",
    //   shutdown_with_message: true, // Windows only flag: process.platform === "win32"?
      env: {
        LOG_LEVEL: "info",
      },
    }
  ]
};