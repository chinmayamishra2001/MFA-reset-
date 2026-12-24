module.exports = {
  apps: [
    {
      name: "whatsapp-api",
      script: "./server.js",
      watch: false,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000
    }
  ]
};