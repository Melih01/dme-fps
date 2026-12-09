//! Optional backend (accounts, friends, match history, leaderboards) on PostgreSQL; see `sim_backend::cli`.
fn main() -> Result<(), Box<dyn std::error::Error>> {
    sim_backend::cli::main()
}
