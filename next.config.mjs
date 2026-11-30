/** @type {import('next').NextConfig} */
const nextConfig = {
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: "bolna-mcp-bolna-ai.vercel.app" }],
        destination: "https://mcp.bolna.ai/:path*",
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
