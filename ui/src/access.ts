export default function access(initialState: { currentUser?: { authenticated?: boolean } } | undefined) {
  const { currentUser } = initialState ?? {};
  return {
    canAdmin: !!currentUser?.authenticated,
  };
}
