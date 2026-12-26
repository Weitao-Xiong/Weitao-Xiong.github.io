// Both addresses use the same authentication, storage and CORS policy.
export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/api/")) {
      return new Response(null, { status: 404 });
    }
    return env.ALBUM.fetch(request);
  }
};
