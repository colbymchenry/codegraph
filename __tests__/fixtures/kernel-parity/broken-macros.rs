//! Expression macros, declared macros and route macros in a file with
//! errors: an empty argument, a stray token, a statement that never ends,
//! and last a macro whose token tree never closes.

macro_rules! check {
    ($e:expr) => {
        assert!($e)
    };
}

macro_rules! passthrough {
    ($($t:tt)*) => { $($t)* };
}

fn pred(x: &u32) -> bool {
    *x > 1
}

fn compute() -> u32 {
    let broken = ;
    2
}

fn macros(items: Vec<u32>, f: &mut Formatter) {
    check!(items.iter().all(pred));
    passthrough!(compute());
    format!("{} {}", compute(), self.code.as_str(), , $);
    println!("{}", Foo::new().bar(), x.y::<u8>());
    assert_eq!(compute(), , 3);
    write!(f, "{}", self.a.b());
    let = 1;
    matches!(mode, Mode::A | Mode::B if compute() > 1);
    vec![pred; compute()];
    json!({"k": compute(), "j": });
    crate::check!(compute() == 2);
}

fn routes() {
    rocket::build()
        .mount("/", routes![api::index, api::users::list, ])
        .register("/", catchers![not_found, crate::errors::internal]);
    x = ;
}

fn not_found() {}

fn tail() {
    let x = compute();
    debug_assert!(items.is_empty() || pred(&x);
}
